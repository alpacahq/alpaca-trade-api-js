declare module "*scripts/openapi-drift/spec-security.mjs" {
  export class SpecSecurityError extends Error {
    constructor(message: string);
  }
  export const ALLOWED_ALPACA_HOSTS: ReadonlySet<string>;
  export function assertNoDuplicateJsonKeys(raw: string, label: string): void;
  export function assertSafeOpenApiSpec(
    doc: unknown,
    label: string,
    opts?: { forbidReservedExtensions?: boolean },
  ): void;
  export function validatePinnedSpecJson(relPath: string, raw: string): unknown;
}
