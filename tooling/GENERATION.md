# OpenAPI Regeneration Tooling

This package regenerates the `@alpacahq/alpaca-trade-api` REST clients/models from
Alpaca's OpenAPI specs **reproducibly** and **regeneration-safely**. It is a
private, standalone package (not part of the published SDK) with its own
dependencies and tests.

The headline invariant: running the pipeline against the pinned specs reproduces
the committed `src/trading/{apis,models,index.ts}` and
`src/market-data/{apis,models,index.ts}` trees **byte-for-byte** (the
"empty-diff" property). Every hand-required deviation from stock
`typescript-fetch` output is encoded declaratively — in forked Mustache
templates or JSON Patch overlays — never as a hand-edit of generated files.

The pipeline is maintainer-owned, but anyone may run offline reproduction or
dry-run previews locally for testing and diagnostics. Only maintainers adopt
pinned specifications or commit changes to generation inputs and generated
trees.

## Quick start

```bash
# From the SDK repo root:
npm run generate:offline             # safe local reproduction from pinned specs
npm run generate -- --dry-run --yes  # safe live preview without writes

# Maintainer-only adoption:
npm run generate                     # fetch, diff, confirm, adopt, and regenerate

# Useful flags (after `--`):
npm run generate -- --target trading      # one target only
npm run generate -- --offline --dry-run   # plan without writing anything
npm run generate -- --yes                 # auto-adopt only when no breaking spec changes exist
npm run generate -- --yes --allow-breaking
                                          # explicit override after breaking-change review
npm run generate -- --yes --allow-breaking --keep-failed-adopt --skip-safety-gate --report-dir .work/adopt
                                          # CI adopt mode: retain candidate pins on failure + write reports

# Security audit & SDK compatibility tools (in tooling/):
npm --prefix tooling run audit            # TypeScript AST security audit on generated trees
npm --prefix tooling run sdk-api-diff -- --base-ref HEAD --report-dir .work/adopt
                                          # classify breaking/minor/patch/none vs HEAD
```

Requirements: Node.js `>=24.22.1 <25` or `>=26.12.1 <27` (see the repository
`.nvmrc`, which pins 24.22.1) and a **real JDK** (openapi-generator is a Java
tool).
The pipeline auto-detects a JDK (`java` on PATH → `/usr/libexec/java_home` →
Homebrew keg-only `openjdk`) and prepends it to PATH for the run only. If none is
found: `brew install openjdk`.

## What the pipeline does (`src/run.ts`)

1. **Ensure toolchain** — download the pinned generator jar (`scripts/ensure-jar.sh`,
   version locked in `openapitools.json`) and locate a working JDK (`src/env.ts`).
2. **Fetch + diff** (skipped with `--offline`) — fetch the latest specs from
   `docs.alpaca.markets`, canonicalize them (`src/jsonCanonical.ts`), and show a
   semantic diff vs the pinned specs (`src/specDiff.ts`: schemas added/removed/
   modified, operations added/removed, plus **operations moved** (first tag
   changed → different generated `Api` class) and **operations renamed**
   (`operationId` changed → different generated method name). Moves/renames are
   the early warning that the hand-written facade/capability map will need
   rewiring — e.g. the clock retag surfaced as
   `GET /v3/clock: "Clock" -> "Calendar"` before any code broke).
3. **Confirm + adopt**: prompt before overwriting the pinned spec. `--yes` auto-adopts non-breaking changes, while a non-interactive real adoption containing any breaking spec change (removed schemas/operations, moved/renamed operations, or breaking schema/operation contract changes) refuses before any spec write unless `--allow-breaking` (or its legacy alias `--allow-breaking-spec-removals`) is also supplied. `--dry-run --yes` remains fully write-free and does not require the override. Interactive mode lists breaking changes and keeps the existing confirmation prompt. Declining keeps the current baseline. Every selected candidate is overlaid and its SSE contracts are validated before any selected pinned spec is written, so one invalid target cannot leave a partially adopted baseline.
4. **Derive** — apply the per-target JSON Patch overlay to the pinned spec
   (`src/overlay.ts`) to produce the generator input in `.work/derived/`. A stale
   overlay path is a hard failure (`OverlayDriftError`). `src/sseContract.ts`
   and `src/travelRuleContract.ts` then validate the narrow template contracts
   before generation.
5. **Generate** — run `openapi-generator` with the forked templates
   (`templates/typescript-fetch/`) into `../src/<target>`.
6. **Stale-file cleanup** — delete committed `apis/`/`models/` files that the new
   `.openapi-generator/FILES` manifest no longer lists (`src/staleClean.ts`);
   `runtime.ts` is protected.
7. **Safety gate** — run the SDK's `typecheck`, `lint`, `test`, `docs:api`
   (generates the documentation site's API reference under `docs/docs/api/` via
   `scripts/gen-docs-api-reference.ts`), plus the tooling's own `typecheck` +
   `test`.
8. **Orphan report** — diff normalized `apis/index.ts` + `models/index.ts`
   snapshots before/after (`src/exportsSnapshot.ts`), including both
   `export * from` modules and named/type/aliased re-exported symbols. Dry runs
   project orphan risks directly from removed schemas and operations. Search all
   hand-written risk surfaces: `src/client.ts`, `src/orders.ts`,
   `src/marketDataShapes.ts`, `src/capabilities.ts`, `src/streaming/`,
   `src/index.ts`, `src/rest.ts`, and `scripts/api-reference/examples.ts`.
   Finally print `git status` for the generated trees.

## Durability mechanisms (the regeneration-safe patches)

The generated trees are frozen output; we never hand-edit them. The thirteen classes of deviation we need are encoded as follows:

OpenAPI Generator 7.14 emits trailing spaces where optional Mustache values are
empty. `.gitattributes` excludes only generated API/model files from Git's
`blank-at-eol` warning so stock-compatible output does not create false-positive
release checks; hand-written files remain covered.

### 1. Null-safe required arrays — forked template

Stock `typescript-fetch` deserializes a **required** object array as
`(json['x'] as Array<any>).map(XFromJSON)` with no null guard, so a `null` array
in a payload throws. `templates/typescript-fetch/modelGeneric.mustache` adds a
`json['x'] == null ? [] :` guard for required non-nullable arrays (both the plain
and `Set`/`uniqueItems` forms). This applies to every current and future required
array automatically — no per-model spec changes. Reproduces 15 model files.

### 2. Null-safe required maps — forked template

Alpaca can return `null` for a required symbol-keyed map when no requested
symbols have matching data. Stock `typescript-fetch` either passes that value
through despite a non-nullable type or calls `mapValues(null, ...)` and throws.
`templates/typescript-fetch/modelGeneric.mustache` normalizes required,
non-nullable maps and free-form objects to `{}` before either path. This applies
to every current and future required map automatically and reproduces 27
market-data model files.

### 3. Undocumented-field passthrough — vendor extension + forked template

Seven trading models keep unknown fields during deserialization (`...json` spread + `extends Record<string, unknown>`) so consumers can inspect undocumented response fields. Serialization deliberately emits only documented fields. This is gated on a vendor extension `x-ts-passthrough` (added by the trading overlay) and emitted by the forked `modelGeneric.mustache` / `modelGenericInterfaces.mustache`. Models: `Account`, `Order`, `AccountConfigurations`, `OptionContract`, `GetAccountActivities200ResponseInner`, `CorporateAnnouncement`, and `ClosePositionError`. The overlay removes the latter's `additionalProperties` marker after testing its exact upstream shape. This prevents OpenAPI Generator from dropping that model from the `PositionClosedResponseBody` one-of imports while preserving unknown response fields through `x-ts-passthrough`.

### 4. Feed enum tightening — spec overlay

The market-data `stock_auction_feed` parameter is an untyped `string` upstream.
`overlays/market-data.patch.json` retargets it to the existing
`stock_historical_feed` enum schema so the two auction operations type `feed?:
StockHistoricalFeed` instead of `feed?: string`.

### 5. Binary logo response — spec overlay

The OpenAPI 3.1 logo response declares `type: string` with
`contentMediaType: image/png`, but OpenAPI Generator 7.14 ignores
`contentMediaType` and emits a text response. The market-data overlay adds the
equivalent `format: binary` hint to the derived generator input so `LogosApi`
continues to return a `Blob` without modifying the pinned upstream spec.

### 6. Complete `oneOf` output — forked template

OpenAPI Generator 7.14 omits imports for discriminator-mapped `oneOf` models and
does not emit an `instanceOfX` guard for `oneOf` aliases. The former makes
market-data `CorporateActionEvent` uncompilable; the latter breaks a nested
Trading activity union that imports `instanceOfActivityV2DetailNTA`.
`templates/typescript-fetch/modelOneOf.mustache` adds the missing discriminator
imports and reusable guards. Discriminator guards delegate to the selected
variant guard instead of accepting the discriminator alone. Deserialization
validates the selected variant, and deserialization or serialization fails
closed for an unknown discriminator rather than returning wire-shaped JSON under
an incompatible generated type. For SSE, that conversion failure is surfaced as
`SseDeserializationError`.
For undiscriminated unions it converts wire JSON before applying generated model
guards, because those guards use camelCase TypeScript property names while the
wire payload uses snake_case. Structural variants can overlap, so conversion and
serialization evaluate every valid candidate and select the one retaining the
most defined properties instead of silently dropping fields through the first,
less-specific match. The trading overlay marks the intentionally compatible
CDIV/CGD/DIVSPD activity-detail variants with
`x-ts-one-of-merge-models`; only that explicit group fills missing keys from
another candidate, without overwriting the selected primary. This preserves
fields such as `long_term_rate` without grafting fields from loosely matching,
semantically unrelated activity variants. The same scoped merge applies to
serialized wire candidates. Unmarked structural unions retain one selected
variant. If a future array-valued union is explicitly marked, compatible
candidates merge missing object fields by array index; unmarked arrays remain
selected-only. Discriminator guards read the typed property name while
serialization emits only the wire property name. `src/oneOfContract.ts` fails
generation if a merge marker moves, names a model outside that schema's
`oneOf`, or diverges from the reviewed trading compatibility group.
The required merge candidates also have reviewed structural fingerprints that
include transitive `allOf` references, property names and wire types/formats,
enums, and required sets. Any shape drift stops generation until the merge
behavior is reviewed and the pinned fingerprint is updated deliberately.

### 7. Typed Server-Sent Events — vendor extension + validator + forked template

OpenAPI 3.0/3.1 can declare `text/event-stream` but cannot describe the schema of each independently framed `data:` item, and `typescript-fetch` otherwise buffers the body and calls `response.json()`. Approved operations carry `x-typescript-fetch-sse` in the target overlay; optional companion extensions declare reconnect behavior, operation-level default idle timeouts (`x-typescript-fetch-sse-idle-timeout-ms`), initial cursor query parameters (`x-typescript-fetch-sse-initial-cursor`), and the sandbox operation-server index. Strict SSE model validation is gated by `x-ts-strict-sse-model` on SSE item schemas, discriminator-mapped envelopes, nested `oneOf` unions, and reachable composite SSE leaf models, plus envelope-aware `ActivityEventV2.details` dispatch (`x-ts-activity-event-v2`, `x-ts-activity-event-v2-details`, and `x-ts-variant-dispatch-oneof`, pinned against the 45-variant `ActivityV2DetailNTA` union), enforced by `src/sseContract.ts`. Terminal query parameters, initial cursor query parameters, and the Last-Event-ID header are marked on their actual Parameter Objects, allowing the template to use OpenAPI Generator's resolved `paramName` and wire `baseName` rather than guessing wire-to-TypeScript names. The pinned upstream specs remain unchanged.

`src/sseContract.ts` fails generation when an SSE response is unmarked, a marker
is stale or malformed, path/response references are unresolved or cyclic,
successful media types are ambiguous, parameter locations are invalid, or
operation-server metadata is unsafe. It also rejects authentication schemes the
template cannot emit (including cookie API keys) and non-empty path-level server
lists, which OpenAPI Generator does not expose in the operation template
context; stream-specific servers must be copied to the operation by the
overlay. The validator also pins each target's root-server list to the
hand-maintained runtime hosts, so a spec host change cannot silently diverge
from either REST defaults or an SSE stream fallback.
`templates/typescript-fetch/apis.mustache` is the exact pinned 7.14
template with a narrow marked-operation branch that emits
`SSEApiResponse<T>` / `SseSubscription<T>`, operation servers, and the generated
item transformer. Generated authentication is evaluated inside the connector so
function-backed credentials refresh on every initial or reconnect attempt.
Credential resolution is covered by the same cancellation and connection
deadline as the fetch, and an explicit per-call authentication header bypasses
its corresponding provider. Outside the shared deferred-auth stanza described
below, unmarked API output must remain byte-identical to the stock template.

When upgrading OpenAPI Generator, extract the new stock `apis.mustache`, inspect
the marked operation context with `debugOperations`, reapply the narrow branch,
and A/B-generate from the same derived specs. Every API file without an SSE
operation must compare byte-for-byte with stock output.

### 8. Valid Travel Rule combinations — vendor extension + forked template

The upstream `TravelRuleInfo` description requires at least one destination
identifier and either an entity name or both natural-person names, but its
schema marks every field optional. The trading overlay adds
`x-ts-travel-rule-info`; the forked generic model templates emit an intersection
type representing those alternatives and reject incomplete JavaScript values
during serialization. The customization is limited to that marked schema and
does not add validation to other generated models. `src/travelRuleContract.ts`
fails generation if the marker moves, is duplicated, appears outside trading,
or any hardcoded field/type/reference assumption drifts.

### 9. Deadline-bounded generated REST authentication — forked template

Stock `typescript-fetch` awaits asynchronous API-key and OAuth resolvers before
calling the shared transport, which leaves secret-store stalls outside
`timeoutMs` and caller cancellation. The API template emits a lazy
`resolveRequestAuth` hook instead; `src/core/runtime.ts` runs that hook inside
the same attempt deadline as request preparation, rate-limit acquisition,
fetch, middleware, and response-body consumption. Keep all generated auth
branches inside this hook when rebasing the template. Runtime authentication
tests use a generated API method and fail if resolution moves outside the
deadline again.

### 10. International-stock v3 date parameters: spec overlay

The upstream v3 `start` and `end` parameters use `anyOf` with two string formats (`date-time` and `date`). OpenAPI Generator emits that scalar union as an empty object model, causing valid strings to be typed as `{}`. The market-data overlay tests the exact two-branch upstream shape and normalizes each generator input to `type: string`, preserving both accepted wire formats and nanosecond timestamps.

### 11. International-stock v3 response timestamp precision: spec overlay

The upstream v3 bar, quote, and trade schemas reference the shared `date-time` timestamp schema, which OpenAPI Generator maps to JavaScript `Date`. These endpoints promise nanosecond precision, but `Date` retains only milliseconds. The market-data overlay tests the exact shared schema and each timestamp reference before replacing the v3 fields with plain string schemas, keeping generated declarations and runtime values lossless across historical, latest, and snapshot responses. A discovery-based tooling test fails if any new `stock_v3_*` schema references the shared timestamp without receiving the lossless override.

### 12. International-stock v3 historical map conversion: vendor extension + forked template

The upstream historical v3 bar, quote, and trade responses are maps whose values are arrays of models. OpenAPI Generator identifies these properties as primitive maps and otherwise passes nested values through without applying item converters. The market-data overlay tests each exact map-of-array schema before adding `x-ts-map-array-model`, and the generic model template applies the named item converter during deserialization and serialization. This keeps historical responses aligned with latest and snapshot responses if an item model gains converted fields later.

### 13. Explicit nullable account number: vendor extension + forked template

The optional `Account.account_number` property explicitly allows `null`, but stock `typescript-fetch` maps both a missing value and `null` to `undefined`. The trading overlay tests the exact `["string", "null"]` type before adding `x-ts-preserve-explicit-null`; the generic model template then checks for `undefined` rather than using a nullish guard. This keeps the generated `accountNumber?: string | null` declaration truthful without changing unrelated optional nullable properties.

### Credential-gated SSE smoke

The deterministic suite validates framing, hosts, cancellation, reconnects, and
model conversion without credentials. Before a release, optionally validate the
real services with bounded replay windows known to contain data:

```bash
APCA_API_KEY_ID=... \
APCA_API_SECRET_KEY=... \
APCA_SSE_ACTIVITY_SINCE=2026-09-24T00:00:00Z \
APCA_SSE_ACTIVITY_UNTIL=2026-09-25T00:00:00Z \
APCA_SSE_CORPORATE_ACTIONS_SINCE=2026-09-24T00:00:00Z \
APCA_SSE_CORPORATE_ACTIONS_UNTIL=2026-09-25T00:00:00Z \
npm run smoke:sse
```

Set `APCA_PAPER=false` for live trading or
`APCA_MARKET_DATA_SANDBOX=true` for the market-data sandbox. The smoke logs only
event ids; it never logs credentials or payloads. It fails if either bounded
window has no event, so choose windows appropriate to the test account.

## Layout

```
tooling/
  config/            generator configs (one per target)
  overlays/          JSON Patch overlays applied to pinned specs before generation
  specs/             pinned, canonicalized OpenAPI specs (the reproducible baseline)
  templates/         forked Mustache templates (only the files we changed)
  scripts/           ensure-jar.sh
  src/               pipeline modules (pure functions + orchestrator)
  test/              vitest unit tests for the pure modules
  .work/             scratch (gitignored): derived specs, generator work dir
  .cache/            generator jar cache (gitignored)
```

## Refreshing the spec / adopting upstream changes

1. Run `npm run generate -- --dry-run --yes` and review the write-free spec diff,
   overlay projection, and projected orphan risks.
2. Run `npm run generate` and confirm interactively to adopt the new pinned spec (the normal maintainer flow). For non-interactive CLI runs (`--yes`), pre-codegen `specDiff` intentionally matches `alpaca-java`'s conservative OpenAPI rules (flagging any modified schema property or modified operation beyond pure enum/composition widening as potentially breaking), so `--yes` without `--allow-breaking` only passes on pure additions; after explicit owner approval, pass `--allow-breaking` (or its legacy alias `--allow-breaking-spec-removals`). In automated CI drift runs, post-codegen `sdkApiDiff` is the authoritative TypeScript SDK compatibility gate.
3. If generation fails with `OverlayDriftError`, the upstream spec moved a path an
   overlay targets — update the overlay in `overlays/` and re-run.
4. Review the orphan report; update hand-written references if a symbol was
   removed.
5. Commit the regenerated trees together with the updated pinned spec/overlay.

## Pinning & security notes

- Generator version and SHA-256 digest are locked in `openapitools.json`. `scripts/ensure-jar.sh` and `src/jar.ts` verify the cached JAR digest fail-closed before invoking `java -Djava.awt.headless=true -jar` directly (no `npx` or `@openapitools/openapi-generator-cli` wrapper). Bumping the JAR version requires updating both `version` and `sha256` and re-verifying the empty-diff.
- Upstream fetches (`src/fetchSpecs.ts`) reject redirects, enforce a 30s timeout and 25 MiB cap, and run `src/specSecurity.ts` (JSON depth/prototype checks, Unicode BiDi/control-char rejection, external `$ref` blocking, 6-host Alpaca server allowlist, safe path/token checks, and rejection of upstream `x-ts-*`/`x-typescript-fetch-*` vendor extensions) before any overlay or codegen runs.
- Every generation run finishes with `src/generatedCodeAudit.ts` (`npm --prefix tooling run audit`), which parses all generated `.ts` files via the TypeScript Compiler API and enforces relative-only imports, structural call/constructor/callback/arity allowlists, member-assignment root allowlists, end-to-end `urlPath` / `this.request` origin custody, zero dynamic imports or forbidden globals (including CJS globals), zero top-level side effects, and allowlisted HTTPS URLs. The `check`, `docs`, `docs.yaml`, and `release.yaml` jobs also run zero-dependency `node scripts/openapi-drift-guards.mjs audit-trees` before `npm ci --ignore-scripts`, while `regen-invariant` runs `npm --prefix tooling run audit`. Whenever you change `tooling/templates/typescript-fetch/*.mustache`, keep `tooling/src/generatedCodeAudit.ts` and `scripts/openapi-drift/ts-lexical-audit.mjs` in sync.
- Specs are stored canonical (sorted keys, 2-space indent) so diffs reflect real surface changes, not upstream formatting churn.
- Weekly automated adoption runs in `.github/workflows/openapi-drift.yaml` (and manually via `workflow_dispatch`, including a non-mutating `dry_run: true` preview mode that writes reports to the job summary) via a two-job privilege split (`adopt-and-verify` read-only + `publish-pr` validated by zero-dependency `scripts/openapi-drift-guards.mjs` and `scripts/openapi-drift/*.mjs`), reconciling a single rolling `bot/openapi-adopt` PR with human-commit protection, closed-PR orphaned-branch recycling, per-target failure isolation under `--keep-failed-adopt`, self-healing pre-write failure Draft PRs (opening an `--allow-empty` Draft PR labeled `openapi-adopt-failed` when no open PR with real changes or human commits exists, and auto-closing stale untouched bot PRs once upstream drift clears), fail-closed runtime/wire-contract compatibility checks, and collision-safe content-addressed Changesets classification (`.changeset/openapi-adopt-<digest12>.md` via `src/sdkApiDiff.ts`). Because `master` enforces `strict_required_status_checks_policy: true`, `allow_update_branch: false`, and `require_last_push_approval: true`, refresh a stale Ready `bot/openapi-adopt` PR by re-running **Actions -> OpenAPI Drift -> Run workflow** followed by **Actions -> CI -> Run workflow**; when repairing a Draft `bot/openapi-adopt` PR manually, rebase onto `origin/master` locally, commit a human-authored changeset when public declarations or runtime JS changed, remove any `(broken: needs repair)` or `(draft: needs review)` suffix from the PR title and clear resolved failure labels (`sdk-build-failure`, `openapi-adopt-failed`, and `breaking` if no longer applicable), and have a second CODEOWNER approve the final push before squash-merging.
