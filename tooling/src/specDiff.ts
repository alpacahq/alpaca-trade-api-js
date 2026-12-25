import { canonicalize } from "./jsonCanonical.js";

export interface SpecDiffSummary {
  /** Canonical whole-document comparison used as the fail-safe adoption gate. */
  documentModified: boolean;
  /**
   * True when the canonical document changed in ways the semantic classifier
   * treats as equivalent (e.g. OAS 3.1 nullable or binary media-type spelling).
   */
  pinTextDrift: boolean;
  schemasAdded: string[];
  schemasRemoved: string[];
  /** Non-additive / breaking schema changes. */
  schemasModified: string[];
  /** Additive schema changes (doc-only, added enum/union values, optional props). */
  schemasExtended: string[];
  operationsAdded: string[];
  operationsRemoved: string[];
  /** Non-additive / breaking changes on existing operations. */
  operationsModified: string[];
  /** Additive changes on existing operations (doc-only, widened security/enums/unions). */
  operationsExtended: string[];
  /**
   * Operations present in both specs whose first tag changed. typescript-fetch
   * groups operations into `<Tag>Api` classes by first tag, so a tag change
   * relocates the generated method to a different Api. Format: `METHOD path: "old" -> "new"`.
   */
  operationsMoved: string[];
  /**
   * Operations present in both specs whose `operationId` changed (or whose path
   * moved while keeping the same `operationId`).
   */
  operationsRenamed: string[];
  enumValuesAdded: string[];
  enumValuesRemoved: string[];
  /** Keyed by `"operation <key>"` or `"schema <name>"`; explains why it was classified. */
  changeDetails: Record<string, string>;
}

const HTTP_METHODS = [
  "get",
  "put",
  "post",
  "delete",
  "patch",
  "options",
  "head",
  "trace",
];

const DOC_KEYS = new Set([
  "description",
  "summary",
  "example",
  "examples",
  "externalDocs",
]);

const IGNORABLE_OPERATION_KEYS = new Set([
  "tags",
  "x-codegen-request-body-name",
]);

// Maps whose keys are author-chosen names (e.g. a property literally named "description").
const NAME_KEYED_MAPS = new Set([
  "properties",
  "patternProperties",
  "responses",
  "content",
  "headers",
  "encoding",
  "schemas",
  "requestBodies",
  "variables",
  "links",
  "callbacks",
  "securitySchemes",
]);

const BINARY_MEDIA_TYPES = new Set([
  "application/octet-stream",
  "application/pdf",
]);
const BINARY_MEDIA_PREFIXES = ["image/"];

// Union compositions only: adding a member widens the accepted set.
// `allOf` is an intersection and is never folded as additive.
const COMPOSITION_KEYS = new Set(["oneOf", "anyOf"]);

type JsonObject = Record<string, unknown>;

type AnySpec = {
  security?: unknown;
  components?: { schemas?: Record<string, unknown> };
  paths?: Record<string, Record<string, unknown>>;
};

function asRecord(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function fingerprint(value: unknown): string {
  return canonicalize(value);
}

function stripDocs(node: unknown, nameKeyed = false): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => stripDocs(item, false));
  }
  const rec = asRecord(node);
  if (!rec) return node;
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(rec)) {
    if (!nameKeyed && DOC_KEYS.has(key)) continue;
    out[key] = stripDocs(value, !nameKeyed && NAME_KEYED_MAPS.has(key));
  }
  return out;
}

function isBinaryMediaType(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const media = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return (
    BINARY_MEDIA_TYPES.has(media) ||
    BINARY_MEDIA_PREFIXES.some((prefix) => media.startsWith(prefix))
  );
}

function isNullOnlySchema(schema: unknown): boolean {
  const rec = asRecord(schema);
  if (!rec || rec.type !== "null") return false;
  for (const key of Object.keys(rec)) {
    if (!DOC_KEYS.has(key) && key !== "type" && key !== "title" && key !== "default") {
      return false;
    }
  }
  return true;
}

function foldNullableComposition(schema: JsonObject): JsonObject {
  for (const key of ["anyOf", "oneOf"] as const) {
    const members = schema[key];
    if (!Array.isArray(members) || members.length !== 2) continue;
    const nulls = members.filter(isNullOnlySchema);
    const others = members.filter((m) => !isNullOnlySchema(m));
    const other = others.length === 1 ? asRecord(others[0]) : undefined;
    if (nulls.length !== 1 || !other) continue;
    const folded: JsonObject = {};
    for (const [k, v] of Object.entries(schema)) {
      if (k !== key) folded[k] = v;
    }
    Object.assign(folded, other);
    folded.nullable = true;
    return folded;
  }
  return schema;
}

function normalizeEquivalences(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(normalizeEquivalences);
  }
  const rec = asRecord(node);
  if (!rec) return node;
  const normalized: JsonObject = {};
  for (const [key, value] of Object.entries(rec)) {
    normalized[key] = normalizeEquivalences(value);
  }
  const typeVal = normalized.type;
  if (Array.isArray(typeVal) && typeVal.length === 2 && typeVal.includes("null")) {
    const nonNull = typeVal.filter((t) => t !== "null");
    if (nonNull.length === 1) {
      normalized.type = nonNull[0];
      normalized.nullable = true;
    }
  }
  if (
    normalized.type === "string" &&
    (normalized.format === "binary" || isBinaryMediaType(normalized.contentMediaType))
  ) {
    normalized.format = "binary";
    delete normalized.contentMediaType;
  }
  return foldNullableComposition(normalized);
}

function foldAddedEnumValues(oldNode: unknown, newNode: unknown): [unknown, boolean] {
  const oldRec = asRecord(oldNode);
  const newRec = asRecord(newNode);
  if (oldRec && newRec) {
    const folded: JsonObject = {};
    let widened = false;
    for (const [key, newVal] of Object.entries(newRec)) {
      const oldVal = oldRec[key];
      if (key === "enum" && Array.isArray(oldVal) && Array.isArray(newVal)) {
        const oldSet = new Set(oldVal.map(String));
        const newSet = new Set(newVal.map(String));
        const isSubset = [...oldSet].every((v) => newSet.has(v));
        if (isSubset) {
          folded[key] = oldVal;
          if (newSet.size > oldSet.size) widened = true;
          continue;
        }
      }
      if (COMPOSITION_KEYS.has(key) && Array.isArray(oldVal) && Array.isArray(newVal)) {
        folded[key] = newVal;
        continue;
      }
      const [nested, nestedWidened] = foldAddedEnumValues(oldVal, newVal);
      folded[key] = nested;
      widened = widened || nestedWidened;
    }
    return [folded, widened];
  }
  if (Array.isArray(oldNode) && Array.isArray(newNode) && oldNode.length === newNode.length) {
    const out: unknown[] = [];
    let widened = false;
    for (let i = 0; i < oldNode.length; i += 1) {
      const [item, itemWidened] = foldAddedEnumValues(oldNode[i], newNode[i]);
      out.push(item);
      widened = widened || itemWidened;
    }
    return [out, widened];
  }
  return [newNode, false];
}

function memberPairWiden(
  oldItem: unknown,
  newItem: unknown,
): { matched: boolean; enumWidened: boolean; compositionWidened: boolean } {
  const oldFp = fingerprint(oldItem);
  if (fingerprint(newItem) === oldFp) {
    return { matched: true, enumWidened: false, compositionWidened: false };
  }
  const [enumFolded, enumWidened] = foldAddedEnumValues(oldItem, newItem);
  if (fingerprint(enumFolded) === oldFp) {
    return { matched: true, enumWidened, compositionWidened: false };
  }
  const comp = foldAddedCompositionMembers(oldItem, enumFolded);
  if (fingerprint(comp.folded) === oldFp) {
    return {
      matched: true,
      enumWidened: enumWidened || comp.enumWidened,
      compositionWidened: comp.compositionWidened,
    };
  }
  return { matched: false, enumWidened: false, compositionWidened: false };
}

function matchCompositionMembers(
  oldMembers: unknown[],
  newMembers: unknown[],
): {
  extraMembers: unknown[];
  enumWidened: boolean;
  compositionWidened: boolean;
  pairs: Array<[number, number]>;
} | null {
  const remaining = newMembers.map((_, idx) => idx);
  const unmatched: Array<[number, unknown]> = [];
  const pairs: Array<[number, number]> = [];

  for (let oldIdx = 0; oldIdx < oldMembers.length; oldIdx += 1) {
    const oldItem = oldMembers[oldIdx];
    const oldFp = fingerprint(oldItem);
    const exactPos = remaining.findIndex((idx) => fingerprint(newMembers[idx]) === oldFp);
    if (exactPos !== -1) {
      const [chosen] = remaining.splice(exactPos, 1);
      pairs.push([oldIdx, chosen!]);
    } else {
      unmatched.push([oldIdx, oldItem]);
    }
  }

  let enumWidened = false;
  let compositionWidened = false;
  while (unmatched.length > 0) {
    let bestPos = -1;
    let bestCandidates: Array<{
      idx: number;
      enumWidened: boolean;
      compositionWidened: boolean;
    }> = [];
    for (let pos = 0; pos < unmatched.length; pos += 1) {
      const [, oldItem] = unmatched[pos]!;
      const candidates: typeof bestCandidates = [];
      for (const idx of remaining) {
        const res = memberPairWiden(oldItem, newMembers[idx]);
        if (res.matched) {
          candidates.push({
            idx,
            enumWidened: res.enumWidened,
            compositionWidened: res.compositionWidened,
          });
        }
      }
      if (bestPos === -1 || candidates.length < bestCandidates.length) {
        bestPos = pos;
        bestCandidates = candidates;
        if (candidates.length <= 1) break;
      }
    }
    const [oldIdx] = unmatched.splice(bestPos, 1)[0]!;
    if (bestCandidates.length === 0) return null;
    const chosen = bestCandidates[0]!;
    const remPos = remaining.indexOf(chosen.idx);
    remaining.splice(remPos, 1);
    pairs.push([oldIdx, chosen.idx]);
    enumWidened = enumWidened || chosen.enumWidened;
    compositionWidened = compositionWidened || chosen.compositionWidened;
  }

  return {
    extraMembers: remaining.map((idx) => newMembers[idx]),
    enumWidened,
    compositionWidened,
    pairs,
  };
}

function foldAddedCompositionMembers(
  oldNode: unknown,
  newNode: unknown,
): { folded: unknown; compositionWidened: boolean; enumWidened: boolean } {
  const oldRec = asRecord(oldNode);
  const newRec = asRecord(newNode);
  if (oldRec && newRec) {
    const folded: JsonObject = {};
    let compositionWidened = false;
    let enumWidened = false;
    for (const [key, newVal] of Object.entries(newRec)) {
      const oldVal = oldRec[key];
      if (COMPOSITION_KEYS.has(key) && Array.isArray(oldVal) && Array.isArray(newVal)) {
        const match = matchCompositionMembers(oldVal, newVal);
        if (match !== null) {
          folded[key] = oldVal;
          compositionWidened =
            compositionWidened || match.extraMembers.length > 0 || match.compositionWidened;
          enumWidened = enumWidened || match.enumWidened;
          continue;
        }
      }
      const nested = foldAddedCompositionMembers(oldVal, newVal);
      folded[key] = nested.folded;
      compositionWidened = compositionWidened || nested.compositionWidened;
      enumWidened = enumWidened || nested.enumWidened;
    }
    return { folded, compositionWidened, enumWidened };
  }
  if (Array.isArray(oldNode) && Array.isArray(newNode) && oldNode.length === newNode.length) {
    const items: unknown[] = [];
    let compositionWidened = false;
    let enumWidened = false;
    for (let i = 0; i < oldNode.length; i += 1) {
      const res = foldAddedCompositionMembers(oldNode[i], newNode[i]);
      items.push(res.folded);
      compositionWidened = compositionWidened || res.compositionWidened;
      enumWidened = enumWidened || res.enumWidened;
    }
    return { folded: items, compositionWidened, enumWidened };
  }
  return { folded: newNode, compositionWidened: false, enumWidened: false };
}

function canonicalSecurityAlternative(requirement: unknown): string {
  const rec = asRecord(requirement);
  if (!rec) return "{}";
  const entries = Object.entries(rec)
    .map(([scheme, scopes]) => [
      scheme,
      Array.isArray(scopes) ? scopes.map(String) : [],
    ] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(Object.fromEntries(entries));
}

function effectiveSecuritySet(operation: JsonObject, documentSecurity: unknown): Set<string> {
  const raw = Object.hasOwn(operation, "security") ? operation.security : documentSecurity;
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.map(canonicalSecurityAlternative));
}

function canonicalSecurityList(set: Set<string>): unknown[] {
  return [...set].sort().map((serialized) => JSON.parse(serialized));
}

function comparableOperation(operation: JsonObject, documentSecurity: unknown): JsonObject {
  const filtered: JsonObject = {};
  for (const [k, v] of Object.entries(operation)) {
    if (!IGNORABLE_OPERATION_KEYS.has(k)) filtered[k] = v;
  }
  const stripped = stripDocs(filtered) as JsonObject;
  stripped.security = canonicalSecurityList(effectiveSecuritySet(operation, documentSecurity));
  return stripped;
}

function mapping(node: unknown, key: string): JsonObject {
  return asRecord(asRecord(node)?.[key]) ?? {};
}

function requiredSet(schema: unknown): Set<string> {
  const req = asRecord(schema)?.required;
  if (!Array.isArray(req)) return new Set();
  return new Set(req.map(String));
}

function parameterMap(operation: unknown): JsonObject {
  const out: JsonObject = {};
  const params = asRecord(operation)?.parameters;
  if (!Array.isArray(params)) return out;
  for (const param of params) {
    const rec = asRecord(param);
    if (rec) {
      out[`${String(rec.in)}:${String(rec.name)}`] = rec;
    }
  }
  return out;
}

function diffKeys(
  oldMap: JsonObject,
  newMap: JsonObject,
): { removed: string[]; added: string[]; changed: string[] } {
  const oldKeys = new Set(Object.keys(oldMap));
  const newKeys = new Set(Object.keys(newMap));
  const removed = [...oldKeys].filter((k) => !newKeys.has(k)).sort();
  const added = [...newKeys].filter((k) => !oldKeys.has(k)).sort();
  const changed = [...oldKeys]
    .filter((k) => newKeys.has(k) && fingerprint(oldMap[k]) !== fingerprint(newMap[k]))
    .sort();
  return { removed, added, changed };
}

function classifySchemaChange(
  oldSchema: unknown,
  newSchema: unknown,
): { breaking: boolean; detail: string } | null {
  const oldBare = normalizeEquivalences(stripDocs(oldSchema));
  const newBare = normalizeEquivalences(stripDocs(newSchema));
  if (fingerprint(oldBare) === fingerprint(newBare)) {
    const oldStripped = stripDocs(oldSchema);
    const newStripped = stripDocs(newSchema);
    if (fingerprint(oldStripped) !== fingerprint(newStripped)) {
      return null; // Equivalent OAS spelling catch-up only.
    }
    if (fingerprint(oldSchema) === fingerprint(newSchema)) {
      return null;
    }
    return { breaking: false, detail: "documentation only" };
  }

  const [enumSurface, enumWidened] = foldAddedEnumValues(oldBare, newBare);
  if (fingerprint(oldBare) === fingerprint(enumSurface)) {
    return {
      breaking: false,
      detail: enumWidened ? "added enum values" : "enum values reordered",
    };
  }

  const comp = foldAddedCompositionMembers(oldBare, enumSurface);
  const totalEnumWidened = enumWidened || comp.enumWidened;
  const newSurface = comp.folded;
  if (fingerprint(oldBare) === fingerprint(newSurface)) {
    const parts: string[] = [];
    if (totalEnumWidened) parts.push("added enum values");
    if (comp.compositionWidened) parts.push("added composition members");
    return {
      breaking: false,
      detail: parts.join("; ") || "composition members reordered",
    };
  }

  const { removed, added, changed } = diffKeys(
    mapping(oldBare, "properties"),
    mapping(newSurface, "properties"),
  );
  const oldReq = requiredSet(oldBare);
  const newReq = requiredSet(newSurface);
  const newlyRequired = [...newReq].filter((k) => !oldReq.has(k)).sort();
  const noLongerRequired = [...oldReq].filter((k) => !newReq.has(k)).sort();

  const omitProperties = (val: unknown): JsonObject => {
    const rec = asRecord(val) ?? {};
    const copy: JsonObject = {};
    for (const [k, v] of Object.entries(rec)) {
      if (k !== "properties") copy[k] = v;
    }
    return copy;
  };
  const keywordsChanged = fingerprint(omitProperties(oldBare)) !== fingerprint(omitProperties(newSurface));

  const parts: string[] = [];
  if (removed.length) parts.push(`removed properties: ${removed.join(", ")}`);
  if (changed.length) parts.push(`changed properties: ${changed.join(", ")}`);
  if (newlyRequired.length) parts.push(`newly required: ${newlyRequired.join(", ")}`);
  if (noLongerRequired.length) parts.push(`no longer required: ${noLongerRequired.join(", ")}`);
  if (keywordsChanged && newlyRequired.length === 0 && noLongerRequired.length === 0) {
    parts.push("schema keywords changed");
  }
  if (added.length) parts.push(`added properties: ${added.join(", ")}`);
  if (totalEnumWidened) parts.push("added enum values");
  if (comp.compositionWidened) parts.push("added composition members");

  const breaking = removed.length > 0 || changed.length > 0 || keywordsChanged;
  return { breaking, detail: parts.join("; ") || "schema changed" };
}

function classifyOperationChange(
  oldOp: JsonObject,
  newOp: JsonObject,
  oldDocSecurity: unknown,
  newDocSecurity: unknown,
): { breaking: boolean; detail: string } | null {
  const oldComp = comparableOperation(oldOp, oldDocSecurity);
  const newComp = comparableOperation(newOp, newDocSecurity);
  const oldBare = normalizeEquivalences(oldComp) as JsonObject;
  const newBare = normalizeEquivalences(newComp) as JsonObject;

  if (fingerprint(oldBare) === fingerprint(newBare)) {
    if (fingerprint(oldComp) !== fingerprint(newComp)) {
      return null; // Equivalent OAS spelling catch-up only.
    }
    const stripIgnorableAndSecurity = (op: JsonObject): JsonObject => {
      const out: JsonObject = {};
      for (const [k, v] of Object.entries(op)) {
        if (!IGNORABLE_OPERATION_KEYS.has(k) && k !== "security") out[k] = v;
      }
      return out;
    };
    if (fingerprint(stripIgnorableAndSecurity(oldOp)) === fingerprint(stripIgnorableAndSecurity(newOp))) {
      return null;
    }
    return { breaking: false, detail: "documentation only" };
  }

  const oldSec = effectiveSecuritySet(oldOp, oldDocSecurity);
  const newSec = effectiveSecuritySet(newOp, newDocSecurity);
  let securityAdded = false;
  let securityBreaking = false;
  let surface: JsonObject = newBare;
  if (fingerprint(canonicalSecurityList(oldSec)) !== fingerprint(canonicalSecurityList(newSec))) {
    const isSuperset = oldSec.size > 0 && [...oldSec].every((s) => newSec.has(s));
    if (isSuperset) {
      securityAdded = true;
      surface = { ...newBare, security: oldBare.security };
    } else {
      securityBreaking = true;
    }
  }

  if (securityAdded && fingerprint(oldBare) === fingerprint(surface)) {
    return { breaking: false, detail: "added security alternatives" };
  }

  const [enumFolded, enumWidened] = foldAddedEnumValues(oldBare, surface);
  if (fingerprint(oldBare) === fingerprint(enumFolded)) {
    const parts: string[] = [];
    if (securityAdded) parts.push("added security alternatives");
    if (enumWidened) parts.push("added enum values");
    return { breaking: false, detail: parts.join("; ") || "enum values reordered" };
  }

  const comp = foldAddedCompositionMembers(oldBare, enumFolded);
  const totalEnumWidened = enumWidened || comp.enumWidened;
  const newSurface = comp.folded as JsonObject;
  if (fingerprint(oldBare) === fingerprint(newSurface)) {
    const parts: string[] = [];
    if (securityAdded) parts.push("added security alternatives");
    if (totalEnumWidened) parts.push("added enum values");
    if (comp.compositionWidened) parts.push("added composition members");
    return { breaking: false, detail: parts.join("; ") || "composition members reordered" };
  }

  const parts: string[] = [];
  const { removed, added, changed } = diffKeys(parameterMap(oldBare), parameterMap(newSurface));
  if (removed.length) parts.push(`removed parameters: ${removed.join(", ")}`);
  if (added.length) parts.push(`added parameters: ${added.join(", ")}`);
  if (changed.length) parts.push(`changed parameters: ${changed.join(", ")}`);
  if (fingerprint(oldBare.requestBody) !== fingerprint(newSurface.requestBody)) {
    parts.push("request body changed");
  }
  const resp = diffKeys(mapping(oldBare, "responses"), mapping(newSurface, "responses"));
  if (resp.removed.length) parts.push(`removed responses: ${resp.removed.join(", ")}`);
  if (resp.added.length) parts.push(`added responses: ${resp.added.join(", ")}`);
  if (resp.changed.length) parts.push(`changed responses: ${resp.changed.join(", ")}`);
  if (totalEnumWidened) parts.push("added enum values");
  if (comp.compositionWidened) parts.push("added composition members");
  if (securityAdded) parts.push("added security alternatives");
  if (securityBreaking) parts.push("security requirements changed");

  // Note: TypeScript SDK compatibility (sdkApiDiff) is the authoritative PR Draft gate;
  // at the OAS contract layer we stay conservative like alpaca-java/openapi_tools.py.
  return { breaking: true, detail: parts.join("; ") || "operation definition changed" };
}

function collectEnums(schema: unknown, pathLabel: string, out: Map<string, Set<string>>): void {
  const rec = asRecord(schema);
  if (rec) {
    if (Array.isArray(rec.enum)) {
      out.set(pathLabel, new Set(rec.enum.map(String)));
    }
    for (const [key, value] of Object.entries(rec)) {
      if (key === "properties") {
        const props = asRecord(value);
        if (props) {
          for (const [propName, propSchema] of Object.entries(props)) {
            collectEnums(propSchema, `${pathLabel}.${propName}`, out);
          }
        }
      } else if (key === "items" || key === "additionalProperties") {
        collectEnums(value, `${pathLabel}.${key}`, out);
      } else if ((key === "allOf" || key === "oneOf" || key === "anyOf") && Array.isArray(value)) {
        value.forEach((part, idx) => collectEnums(part, `${pathLabel}.${key}[${idx}]`, out));
      }
    }
  } else if (Array.isArray(schema)) {
    schema.forEach((item, idx) => collectEnums(item, `${pathLabel}[${idx}]`, out));
  }
}

function collectEnumsPaired(
  oldSchema: unknown,
  newSchema: unknown,
  pathLabel: string,
  oldOut: Map<string, Set<string>>,
  newOut: Map<string, Set<string>>,
): void {
  if (oldSchema == null) {
    collectEnums(newSchema, pathLabel, newOut);
    return;
  }
  if (newSchema == null) {
    collectEnums(oldSchema, pathLabel, oldOut);
    return;
  }
  const oldRec = asRecord(oldSchema);
  const newRec = asRecord(newSchema);
  if (oldRec && newRec) {
    if (Array.isArray(oldRec.enum)) oldOut.set(pathLabel, new Set(oldRec.enum.map(String)));
    if (Array.isArray(newRec.enum)) newOut.set(pathLabel, new Set(newRec.enum.map(String)));
    const keys = new Set([...Object.keys(oldRec), ...Object.keys(newRec)]);
    for (const key of keys) {
      const oldVal = oldRec[key];
      const newVal = newRec[key];
      if (key === "properties" && asRecord(oldVal) && asRecord(newVal)) {
        const oldProps = oldVal as JsonObject;
        const newProps = newVal as JsonObject;
        for (const prop of new Set([...Object.keys(oldProps), ...Object.keys(newProps)])) {
          collectEnumsPaired(oldProps[prop], newProps[prop], `${pathLabel}.${prop}`, oldOut, newOut);
        }
      } else if (key === "items" || key === "additionalProperties") {
        collectEnumsPaired(oldVal, newVal, `${pathLabel}.${key}`, oldOut, newOut);
      } else if (COMPOSITION_KEYS.has(key) && Array.isArray(oldVal) && Array.isArray(newVal)) {
        const match = matchCompositionMembers(oldVal, newVal);
        if (match !== null) {
          const pairedNew = new Set(match.pairs.map(([, newIdx]) => newIdx));
          for (const [oldIdx, newIdx] of match.pairs) {
            collectEnumsPaired(
              oldVal[oldIdx],
              newVal[newIdx],
              `${pathLabel}.${key}[${oldIdx}]`,
              oldOut,
              newOut,
            );
          }
          newVal.forEach((item, newIdx) => {
            if (!pairedNew.has(newIdx)) {
              collectEnums(item, `${pathLabel}.${key}[+${newIdx}]`, newOut);
            }
          });
        } else {
          oldVal.forEach((part, idx) => collectEnums(part, `${pathLabel}.${key}[${idx}]`, oldOut));
          newVal.forEach((part, idx) => collectEnums(part, `${pathLabel}.${key}[${idx}]`, newOut));
        }
      } else {
        if (Object.hasOwn(oldRec, key)) collectEnums(oldVal, `${pathLabel}.${key}`, oldOut);
        if (Object.hasOwn(newRec, key)) collectEnums(newVal, `${pathLabel}.${key}`, newOut);
      }
    }
  } else if (Array.isArray(oldSchema) && Array.isArray(newSchema) && oldSchema.length === newSchema.length) {
    for (let i = 0; i < oldSchema.length; i += 1) {
      collectEnumsPaired(oldSchema[i], newSchema[i], `${pathLabel}[${i}]`, oldOut, newOut);
    }
  } else {
    collectEnums(oldSchema, pathLabel, oldOut);
    collectEnums(newSchema, pathLabel, newOut);
  }
}

function collectContentEnumsPaired(
  oldContent: unknown,
  newContent: unknown,
  pathLabel: string,
  oldOut: Map<string, Set<string>>,
  newOut: Map<string, Set<string>>,
): void {
  const oldRec = asRecord(oldContent) ?? {};
  const newRec = asRecord(newContent) ?? {};
  for (const mediaType of [...new Set([...Object.keys(oldRec), ...Object.keys(newRec)])].sort()) {
    collectEnumsPaired(
      asRecord(oldRec[mediaType])?.schema,
      asRecord(newRec[mediaType])?.schema,
      `${pathLabel} ${mediaType}`,
      oldOut,
      newOut,
    );
  }
}

function collectOperationEnumsPaired(
  oldOp: JsonObject,
  newOp: JsonObject,
  opKey: string,
  oldOut: Map<string, Set<string>>,
  newOut: Map<string, Set<string>>,
): void {
  const oldParams = parameterMap(oldOp);
  const newParams = parameterMap(newOp);
  for (const key of [...new Set([...Object.keys(oldParams), ...Object.keys(newParams)])].sort()) {
    const pOld = asRecord(oldParams[key]) ?? {};
    const pNew = asRecord(newParams[key]) ?? {};
    const pLoc = `${opKey} parameter ${key}`;
    collectEnumsPaired(pOld.schema, pNew.schema, pLoc, oldOut, newOut);
    collectContentEnumsPaired(pOld.content, pNew.content, pLoc, oldOut, newOut);
  }
  collectContentEnumsPaired(
    mapping(oldOp, "requestBody").content,
    mapping(newOp, "requestBody").content,
    `${opKey} request body`,
    oldOut,
    newOut,
  );
  const oldResps = mapping(oldOp, "responses");
  const newResps = mapping(newOp, "responses");
  for (const status of [...new Set([...Object.keys(oldResps), ...Object.keys(newResps)])].sort()) {
    collectContentEnumsPaired(
      asRecord(oldResps[status])?.content,
      asRecord(newResps[status])?.content,
      `${opKey} response ${status}`,
      oldOut,
      newOut,
    );
  }
}

interface OperationInfo {
  tag?: string;
  operationId?: string;
  value: JsonObject;
}

function schemas(spec: AnySpec): Record<string, unknown> {
  return spec.components?.schemas ?? {};
}

function operationDetails(spec: AnySpec): Map<string, OperationInfo> {
  const out = new Map<string, OperationInfo>();
  for (const [pathKey, item] of Object.entries(spec.paths ?? {})) {
    const pathRec = asRecord(item);
    if (!pathRec) continue;
    for (const method of HTTP_METHODS) {
      const op = asRecord(pathRec[method]);
      if (!op) continue;
      const tag =
        Array.isArray(op.tags) && typeof op.tags[0] === "string" ? op.tags[0] : undefined;
      const operationId = typeof op.operationId === "string" ? op.operationId : undefined;
      out.set(`${method.toUpperCase()} ${pathKey}`, {
        tag,
        operationId,
        value: op,
      });
    }
  }
  return out;
}

/** Compute semantic OpenAPI surface diff between pinned and candidate specs. */
export function summarizeSpecDiff(base: unknown, next: unknown): SpecDiffSummary {
  const baseSpec = (asRecord(base) ?? {}) as AnySpec;
  const nextSpec = (asRecord(next) ?? {}) as AnySpec;

  const baseSchemas = schemas(baseSpec);
  const nextSchemas = schemas(nextSpec);
  const baseSchemaKeys = new Set(Object.keys(baseSchemas));
  const nextSchemaKeys = new Set(Object.keys(nextSchemas));

  const schemasAdded = [...nextSchemaKeys].filter((k) => !baseSchemaKeys.has(k)).sort();
  const schemasRemoved = [...baseSchemaKeys].filter((k) => !nextSchemaKeys.has(k)).sort();
  const schemasModified: string[] = [];
  const schemasExtended: string[] = [];
  const changeDetails: Record<string, string> = {};

  for (const name of [...nextSchemaKeys].filter((k) => baseSchemaKeys.has(k)).sort()) {
    const classified = classifySchemaChange(baseSchemas[name], nextSchemas[name]);
    if (classified !== null) {
      (classified.breaking ? schemasModified : schemasExtended).push(name);
      changeDetails[`schema ${name}`] = classified.detail;
    }
  }

  const baseDetails = operationDetails(baseSpec);
  const nextDetails = operationDetails(nextSpec);
  const baseOpKeys = new Set(baseDetails.keys());
  const nextOpKeys = new Set(nextDetails.keys());

  let operationsAdded = [...nextOpKeys].filter((o) => !baseOpKeys.has(o)).sort();
  let operationsRemoved = [...baseOpKeys].filter((o) => !nextOpKeys.has(o)).sort();
  const operationsModified: string[] = [];
  const operationsExtended: string[] = [];
  const operationsMoved: string[] = [];
  const operationsRenamed: string[] = [];

  // Detect path renames where operationId stayed constant.
  const baseById = new Map<string, string>();
  const nextById = new Map<string, string>();
  for (const [key, info] of baseDetails) {
    if (info.operationId) baseById.set(info.operationId, key);
  }
  for (const [key, info] of nextDetails) {
    if (info.operationId) nextById.set(info.operationId, key);
  }
  for (const [opId, oldKey] of baseById) {
    const newKey = nextById.get(opId);
    if (!newKey || newKey === oldKey) continue;
    if (operationsRemoved.includes(oldKey) && operationsAdded.includes(newKey)) {
      operationsRenamed.push(`${oldKey} -> ${newKey} (operationId=${opId})`);
      operationsRemoved = operationsRemoved.filter((k) => k !== oldKey);
      operationsAdded = operationsAdded.filter((k) => k !== newKey);
    }
  }

  for (const key of [...nextOpKeys].filter((k) => baseOpKeys.has(k)).sort()) {
    const baseInfo = baseDetails.get(key)!;
    const nextInfo = nextDetails.get(key)!;
    if ((baseInfo.tag ?? "") !== (nextInfo.tag ?? "")) {
      operationsMoved.push(
        `${key}: "${baseInfo.tag ?? "(none)"}" -> "${nextInfo.tag ?? "(none)"}"`,
      );
    }
    if ((baseInfo.operationId ?? "") !== (nextInfo.operationId ?? "")) {
      operationsRenamed.push(
        `${key}: "${baseInfo.operationId ?? "(none)"}" -> "${nextInfo.operationId ?? "(none)"}"`,
      );
    }
    const classified = classifyOperationChange(
      baseInfo.value,
      nextInfo.value,
      baseSpec.security,
      nextSpec.security,
    );
    if (classified !== null) {
      (classified.breaking ? operationsModified : operationsExtended).push(key);
      changeDetails[`operation ${key}`] = classified.detail;
    }
  }

  operationsModified.sort();
  operationsExtended.sort();
  operationsMoved.sort();
  operationsRenamed.sort();

  // Enum diffing across schemas and operations using semantic union pairing.
  const oldEnums = new Map<string, Set<string>>();
  const newEnums = new Map<string, Set<string>>();
  for (const name of [...baseSchemaKeys].filter((k) => nextSchemaKeys.has(k)).sort()) {
    collectEnumsPaired(baseSchemas[name], nextSchemas[name], name, oldEnums, newEnums);
  }
  for (const name of schemasRemoved) {
    collectEnums(baseSchemas[name], name, oldEnums);
  }
  for (const name of schemasAdded) {
    collectEnums(nextSchemas[name], name, newEnums);
  }
  for (const key of [...baseOpKeys].filter((k) => nextOpKeys.has(k)).sort()) {
    collectOperationEnumsPaired(
      baseDetails.get(key)!.value,
      nextDetails.get(key)!.value,
      key,
      oldEnums,
      newEnums,
    );
  }
  for (const key of operationsRemoved) {
    collectOperationEnumsPaired(baseDetails.get(key)!.value, {}, key, oldEnums, newEnums);
  }
  for (const key of operationsAdded) {
    collectOperationEnumsPaired({}, nextDetails.get(key)!.value, key, oldEnums, newEnums);
  }

  const enumValuesAdded: string[] = [];
  const enumValuesRemoved: string[] = [];
  for (const enumPath of [...new Set([...oldEnums.keys(), ...newEnums.keys()])].sort()) {
    const before = oldEnums.get(enumPath) ?? new Set<string>();
    const after = newEnums.get(enumPath) ?? new Set<string>();
    for (const val of [...after].filter((v) => !before.has(v)).sort()) {
      enumValuesAdded.push(`${enumPath}: ${val}`);
    }
    for (const val of [...before].filter((v) => !after.has(v)).sort()) {
      enumValuesRemoved.push(`${enumPath}: ${val}`);
    }
  }

  const documentModified = canonicalize(base) !== canonicalize(next);
  const summary: SpecDiffSummary = {
    documentModified,
    pinTextDrift: false,
    schemasAdded,
    schemasRemoved,
    schemasModified,
    schemasExtended,
    operationsAdded,
    operationsRemoved,
    operationsModified,
    operationsExtended,
    operationsMoved,
    operationsRenamed,
    enumValuesAdded,
    enumValuesRemoved,
    changeDetails,
  };
  summary.pinTextDrift = documentModified && !hasSemanticChanges(summary);
  return summary;
}

export function isBreakingSpecDiff(s: SpecDiffSummary): boolean {
  return (
    s.schemasRemoved.length > 0 ||
    s.schemasModified.length > 0 ||
    s.operationsRemoved.length > 0 ||
    s.operationsModified.length > 0 ||
    s.operationsMoved.length > 0 ||
    s.operationsRenamed.length > 0 ||
    s.enumValuesRemoved.length > 0
  );
}

export function hasSemanticChanges(s: SpecDiffSummary): boolean {
  return (
    s.schemasAdded.length > 0 ||
    s.schemasRemoved.length > 0 ||
    s.schemasModified.length > 0 ||
    s.schemasExtended.length > 0 ||
    s.operationsAdded.length > 0 ||
    s.operationsRemoved.length > 0 ||
    s.operationsModified.length > 0 ||
    s.operationsExtended.length > 0 ||
    s.operationsMoved.length > 0 ||
    s.operationsRenamed.length > 0 ||
    s.enumValuesAdded.length > 0 ||
    s.enumValuesRemoved.length > 0
  );
}

/** Human-readable console summary. */
export function formatSummary(s: SpecDiffSummary): string {
  const counts =
    `schemas: +${s.schemasAdded.length} -${s.schemasRemoved.length} ~${s.schemasModified.length}; ` +
    `operations: +${s.operationsAdded.length} -${s.operationsRemoved.length} ~${s.operationsModified.length}; ` +
    `document: ${s.documentModified ? "modified" : "unchanged"}`;
  const lines = [counts];
  const detail = (label: string, items: string[]) => {
    if (items.length) lines.push(`  ${label}: ${items.join(", ")}`);
  };
  detail("schemas added", s.schemasAdded);
  detail("schemas removed", s.schemasRemoved);
  detail("schemas modified (breaking)", s.schemasModified);
  detail("schemas extended (additive)", s.schemasExtended);
  detail("operations added", s.operationsAdded);
  detail("operations removed", s.operationsRemoved);
  detail("operations modified (breaking)", s.operationsModified);
  detail("operations extended (additive)", s.operationsExtended);
  detail("operations moved (Api change: facade rewiring likely)", s.operationsMoved);
  detail("operations renamed (method name change: facade rewiring likely)", s.operationsRenamed);
  detail("enum values added", s.enumValuesAdded);
  detail("enum values removed", s.enumValuesRemoved);
  if (s.pinTextDrift) {
    lines.push("  pin spelling catch-up only (no semantic OpenAPI surface change)");
  }
  return lines.join("\n");
}

export function hasChanges(s: SpecDiffSummary): boolean {
  return s.documentModified || s.pinTextDrift || hasSemanticChanges(s);
}
