/**
 * Typed wrapper around the shared zero-dependency OpenAPI security sanitizer
 * in `scripts/openapi-drift/spec-security.mjs` so `tooling/` and zero-npm CI
 * guard scripts execute the exact same fail-closed validation logic.
 */

import {
  ALLOWED_ALPACA_HOSTS as SHARED_ALLOWED_ALPACA_HOSTS,
  assertNoDuplicateJsonKeys as sharedAssertNoDuplicateJsonKeys,
  assertSafeOpenApiSpec as sharedAssertSafeOpenApiSpec,
  SpecSecurityError,
} from "../../scripts/openapi-drift/spec-security.mjs";

export { SpecSecurityError };

export const ALLOWED_ALPACA_HOSTS: ReadonlySet<string> = SHARED_ALLOWED_ALPACA_HOSTS;

export interface SpecSecurityOptions {
  /**
   * When true (default for raw upstream specs), reject maintainer-owned
   * `x-ts-*` and `x-typescript-fetch-*` vendor extensions. Set to false only
   * when validating a spec after applying committed overlays.
   */
  forbidReservedExtensions?: boolean;
}

export function assertNoDuplicateJsonKeys(raw: string, label = "OpenAPI spec"): void {
  sharedAssertNoDuplicateJsonKeys(raw, label);
}

export function assertSafeOpenApiSpec(
  doc: unknown,
  label = "OpenAPI spec",
  options: SpecSecurityOptions = {},
): asserts doc is Record<string, unknown> {
  sharedAssertSafeOpenApiSpec(doc, label, options);
}
