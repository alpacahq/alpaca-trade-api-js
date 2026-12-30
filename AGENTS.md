# AGENTS.md

Repository-maintenance guidance for project maintainers and AI agents acting on
their behalf on the `@alpacahq/alpaca-trade-api` package. External contributors
should start with [`CONTRIBUTING.md`](CONTRIBUTING.md).

Anyone may run the generation pipeline locally to verify reproducibility or
preview upstream changes. Maintainers own adoption of pinned specifications and
all committed changes to generation inputs or generated output.

For application code that consumes this SDK, read [`LLMS.md`](LLMS.md) or install
the equivalent [`skills/alpaca-trade-api-sdk/SKILL.md`](skills/alpaca-trade-api-sdk/SKILL.md).
For documentation-site authoring and local preview, read
[`docs/README.md`](docs/README.md).

## Overview

`@alpacahq/alpaca-trade-api` is the Alpaca JavaScript/TypeScript SDK for the
**Trading API** and **Market Data API**. The REST clients/models are generated
with OpenAPI Generator via the **reproducible pipeline in `tooling/`**
(`npm run generate`);
they stay a faithful snapshot of Alpaca's OpenAPI spec, and every convenience is
hand-written in separate modules (see the first convention below). Crucially,
the generated trees are **never hand-edited** — every required deviation from
stock generator output is encoded declaratively in forked Mustache templates or
JSON Patch overlays, so regeneration reproduces the committed trees byte-for-byte.
See `tooling/GENERATION.md` for the full design. Notable behaviors to preserve
when editing:

- null-safe collection deserialization (`null` required arrays/maps become
  `[]`/`{}`),
- opt-in retry/backoff (`retry`), request timeouts (`timeoutMs`), default
  `User-Agent`,
- typed `ApiError` parsing the `{ code, message }` envelope,
- undocumented-field passthrough on key trading models,
- a `pagination` helper, and a `vitest` test suite.

## Conventions

- **Generated vs hand-written — never hand-edit the generated trees.** The
  `src/trading/{apis,models,index.ts}` and `src/market-data/{apis,models,index.ts}`
  trees are generator output, reproduced by `npm run generate` (see `tooling/`).
  Treat them as derived artifacts: **never hand-edit them**. Maintainer-owned
  changes to generated output must update the relevant spec, overlay, or template
  in `tooling/` and regenerate — `npm run generate:offline` must reproduce the
  trees byte-for-byte. All
  behavior, ergonomics, and fixes live in hand-written modules outside those trees
  (`src/client.ts`, `src/orders.ts`, `src/marketDataShapes.ts`,
  `src/core/runtime.ts`, `src/streaming/`, ...).
- **Regeneration-safe customizations live in `tooling/`.** Thirteen deviations from
  stock `typescript-fetch` are encoded declaratively so they survive every
  regeneration: (1) null-safe required-array deserialization — forked
  `templates/typescript-fetch/modelGeneric.mustache`; (2) null-safe required-map
  deserialization — the same forked template; (3) undocumented-field passthrough
  on 7 trading models: `x-ts-passthrough` vendor extension (trading overlay) +
  forked templates; (4) market-data `feed` enum tightening — market-data overlay;
  (5) binary logo response preservation — market-data overlay; (6) complete,
  lossless `oneOf` imports/type guards/conversion — forked
  `templates/typescript-fetch/modelOneOf.mustache`; (7) typed SSE generation and strict SSE model validation: explicit overlay metadata (including `x-typescript-fetch-sse-initial-cursor`, `x-typescript-fetch-sse-idle-timeout-ms`, `x-ts-strict-sse-model`, `x-ts-activity-event-v2`, `x-ts-activity-event-v2-details`, and `x-ts-variant-dispatch-oneof`) + a fail-closed validator + forked `templates/typescript-fetch/apis.mustache`, `modelGeneric.mustache`, and `modelOneOf.mustache`; (8) valid Travel Rule destination
  and identity combinations — `x-ts-travel-rule-info` (trading overlay) + forked
  generic model templates; (9) deadline-bounded generated REST authentication —
 forked API templates defer asynchronous credential resolution into the shared
 transport attempt; (10) usable international-stock v3 date parameters: the
 market-data overlay normalizes the generator input's equivalent date and
 date-time string union to `type: string`; (11) lossless international-stock v3
 response timestamps: the market-data overlay keeps nanosecond RFC-3339 values
 as strings instead of lossy JavaScript `Date` objects; (12) nested model
 conversion for international-stock v3 historical map-of-array responses:
 `x-ts-map-array-model` (market-data overlay) + forked generic model template;
 (13) preservation of explicit nullable `Account.account_number` values:
 `x-ts-preserve-explicit-null` (trading overlay) + forked generic model template.
 Add new fixes the same way (template or overlay), never as a hand-edit.
- **The transport is shared.** The HTTP transport (retry/backoff, timeouts,
 rate limiting, typed errors, middleware, querystring, response wrappers) lives
 once in `src/core/runtime.ts`. `src/trading/runtime.ts` and
 `src/market-data/runtime.ts` are thin shims that `export *` from it and only
 add their host constants plus a `Configuration` subclass overriding
 `defaultBasePath()`. Make transport changes in `src/core/runtime.ts`; touch the
 shims only for host/base-path concerns. These shims sit inside the generated
 trees but are hand-maintained transport code, protected from regeneration by
 `.openapi-generator-ignore`; treat them as the hand-written exceptions inside
 those otherwise generator-owned trees.
- **Agent guidance has one authored source.** `LLMS.md` is authored;
  `skills/alpaca-trade-api-sdk/SKILL.md` is generated. Edit `LLMS.md`, run
  `npm run agent:skill`, and commit both files. `npm run agent:skill:check`
  verifies full generated-file parity.
- **Edit hand-written `src/` modules directly** for behavior changes; use the
  generation pipeline for the generated trees described above.
- **Keep the capability maps in sync.** When you add an ergonomic helper to
  `TradingClient` / `MarketDataClient` / `OrdersApi` (`src/client.ts`), add it to
  `ergonomicCapabilities` in `src/capabilities.ts` — a test in
  `test/client.test.ts` asserts every listed helper exists on the facade.
- **Linting is scoped to hand-written code.** Biome (linter only; formatter and
  assist are off) lints the hand-maintained TypeScript. The OpenAPI-generated
  `src/trading/{apis,models,index.ts}` and `src/market-data/{apis,models,index.ts}`
  are excluded in `biome.json` — they're generator output, so don't lint or
  hand-edit them.
- Keep the test suite green and add coverage for new behavior.

## Commands

Repository development, documentation, generation, and release tooling require
Node.js `>=24.22.1 <25`; `.nvmrc` pins that minimum locally. CI, release, and
docs workflows use the same security floor with `check-latest`, so they
automatically adopt later Node.js 24 patches. The published SDK remains
compatible with Node.js >= 20 through its `engines` contract, ES2020 output,
Node.js 20 type baseline, and packed-package checks. CI does not execute the
end-of-life Node.js 20 runtime; consumers should upgrade to a currently
supported Node.js LTS release to continue receiving security fixes.

```bash
npm install            # also builds via the `prepare` script
npm run build          # tsup -> dist/ (dual ESM + CJS)
npm run typecheck      # tsc --noEmit (the type authority)
npm test               # vitest
npm run lint           # biome lint (hand-written code; generated apis/models are ignored)
npm run lint:fix       # biome lint --write (apply safe autofixes)
npm run agent:skill    # regenerate the installable Skill from LLMS.md
npm run agent:skill:check  # fail if the generated Skill is stale
npm run generate:offline  # reproduce the trees from pinned specs (no network)
npm run generate -- --dry-run --yes  # preview latest spec changes without writing
npm run generate       # maintainer-only: adopt specs and regenerate REST trees
```

Documentation-specific commands, authored/generated page boundaries, and the
deployment flow are documented in `docs/README.md`.

Regeneration lives in `tooling/` (a separate private package with its own deps
and tests). It needs a real JDK (auto-detected; `brew install openjdk` if
missing). See `tooling/GENERATION.md` for the pipeline, durability mechanisms,
and how to adopt upstream spec changes.

## Releases & changelog (Changesets)

Releases and `CHANGELOG.md` are managed with [Changesets](https://github.com/changesets/changesets). Changelog entries are **human-authored** for all hand-written changes and manually repaired Draft PRs, decoupled from commit messages, so every SDK-consumer-facing change ships with a changeset file describing it and its semver bump. The only exception is `.github/workflows/openapi-drift.yaml`, which may generate a plain-text `.changeset/openapi-adopt-<digest12>.md` (`minor` or `patch`) for verified non-breaking Ready `bot/openapi-adopt` PRs when shipped public TypeScript declarations or runtime JS change.

Stable releases are published from `master` to the npm **`latest`** dist-tag.
The repository uses the standard Changesets flow; release publishing is
performed by GitHub Actions, not from a contributor laptop.

```bash
npm run changeset          # add a changeset: pick patch/minor/major + write the summary
npm run changeset:version  # consume changesets -> bump version + update CHANGELOG.md
```

Workflow:

1. **Per change**: run `npm run changeset`, choose the bump (patch/minor/major), and
   write a one-line, user-facing summary. Commit the generated `.changeset/*.md`
   file alongside the code change. Governance-only documentation, CI, tooling,
   and internal refactors with no SDK-consumer impact need no changeset.
2. **Merge to `master`**: `.github/workflows/release.yaml` opens or updates the
   dedicated **"chore: version packages"** PR when unreleased changesets exist.
3. **Publish**: merging the version PR triggers `.github/workflows/release.yaml` to build, verify, pack, and publish the new version to the **`latest`** dist-tag via npm Trusted Publishing.
4. **Local dry run**: `npm run changeset:version` then inspect the computed version
   and `CHANGELOG.md` before discarding (the release workflow is the source of
   truth for real publishes).

Notes:

- `@changesets/changelog-github` (configured in `.changeset/config.json`, repo
  `alpacahq/alpaca-trade-api-js`, `baseBranch: master`) needs a `GITHUB_TOKEN`
  env var when running `changeset:version` so it can resolve PR/commit/author
  links — e.g. `GITHUB_TOKEN=… npm run changeset:version`. The release workflow
  provides this automatically.
- `access` is `public` in `.changeset/config.json` (the package is scoped
  `@alpacahq/*`).

### Automated release flow on `master`

Releases are automated by GitHub Actions:

- **`.github/workflows/release.yaml`** runs on every push to `master` via [`changesets/action`](https://github.com/changesets/action) (`select-mode`, `version`, `pack`, `publish`, `reconcile`). Every job runs `node scripts/openapi-drift-guards.mjs audit-trees` before `npm ci --ignore-scripts`. When unreleased changesets exist, `version` opens or updates the **"chore: version packages"** PR (bumping `package.json` and `CHANGELOG.md`). Merging that PR builds, verifies, and packs the tarball, publishes it to the **`latest`** dist-tag via npm **Trusted Publishing** (`npm-publish` environment, GitHub Actions OIDC, and SLSA **provenance**), and creates the `v<version>` git tag and GitHub Release.
- **`.github/workflows/ci.yaml`** runs on PRs and pushes to `master`: `check` and `docs` run the zero-dependency `node scripts/openapi-drift-guards.mjs audit-trees` pre-install check before `npm ci --ignore-scripts` (`check` runs typecheck, lint, test, build, and packed-package verification; `docs` builds the Docusaurus site with `onBrokenLinks: "throw"`), and `regen-invariant` runs `npm --prefix tooling run audit`, `npm run generate:offline -- --skip-safety-gate` (asserting the generated trees are byte-for-byte unchanged via `git diff --exit-code`), and on `bot/openapi-adopt` fails if `sdk-api-diff` detects public SDK or runtime JS changes (`semver !== "none"`) with zero pending `.changeset/*.md` files.
- **`.github/workflows/openapi-drift.yaml`** runs weekly (Monday 09:15 UTC) and on `workflow_dispatch` (with optional `dry_run: true` preview and `force_reset_branch: true` recovery inputs) with a two-job privilege split: `adopt-and-verify` (`contents: read`) fetches upstream specs with strict fetch/JSON/AST security gates (isolating per-target failures under `--keep-failed-adopt`), regenerates, verifies post-adopt idempotency for each audited target, classifies TypeScript public API and wire-contract compatibility (`npm --prefix tooling run sdk-api-diff`), runs the full Node.js verification suite, and stages and self-validates only allowlisted paths into an artifact; `publish-pr` (`contents: write`, `pull-requests: write`, `issues: write`) re-validates the artifact from clean `master` via zero-dependency `scripts/openapi-drift-guards.mjs` and reconciles a single rolling `bot/openapi-adopt` PR. On pre-write failures (`changed=false`, `adoptFailed=true`), `publish-pr` preserves any open `bot/openapi-adopt` PR with real changes or human commits untouched, or opens/reconciles an `--allow-empty` Draft PR labeled `openapi-adopt-failed` when no open PR exists, and always fails the workflow run visibly; when a subsequent run is completely clean (`changed=false`, `adoptFailed=false`), any stale untouched bot PR is auto-closed and its remote branch deleted. Safe non-breaking Ready PRs include a content-addressed `.changeset/openapi-adopt-<digest12>.md` (`minor` or `patch`) only when shipped public TypeScript declarations or runtime JavaScript actually change (never overwriting or deleting changesets tracked in `master`, omitted on pin-only or doc-only updates, and always omitted on breaking, failing, or unclassified-runtime Draft PRs). Because `publish-pr` pushes with `GITHUB_TOKEN`, CI does not trigger automatically on Ready bot PRs: trigger CI via **Actions -> CI -> Run workflow** (branch `bot/openapi-adopt`) or by closing and reopening the PR before completing CODEOWNERS review; for Draft PRs, clicking **Ready for review** automatically triggers `CI` (`ready_for_review`). If a maintainer pushes commits to an open `bot/openapi-adopt` PR (or a pre-PR branch with no matching closed PR), subsequent runs skip force-pushing so manual fixes are never overwritten (use `workflow_dispatch` with `force_reset_branch: true` to recycle an unmatched pre-PR branch); orphaned branches left behind by closed PRs are recycled safely via `--force-with-lease`. Because `master` enforces strict up-to-date status checks, `allow_update_branch: false`, and `require_last_push_approval: true`, refresh a stale Ready `bot/openapi-adopt` PR by re-running **Actions -> OpenAPI Drift -> Run workflow** (not a local rebase, which would mark the branch as having human commits) followed by **Actions -> CI -> Run workflow**; when repairing a Draft `bot/openapi-adopt` PR manually, rebase onto `origin/master` locally, add a human-authored changeset if public declarations or runtime JS changed, strip any `(broken: needs repair)` or `(draft: needs review)` suffix from the PR title and remove resolved failure labels (`sdk-build-failure`, `openapi-adopt-failed`, and `breaking` if no longer applicable), and have a second CODEOWNER approve the final push before squash-merging.
- **Keep both security auditors in sync when editing Mustache templates.** Any change to `tooling/templates/typescript-fetch/*.mustache` that introduces new AST or lexical syntax in generated TypeScript must update both `tooling/src/generatedCodeAudit.ts` (TypeScript Compiler API auditor) and `scripts/openapi-drift/ts-lexical-audit.mjs` (zero-dependency lexical auditor), plus tests in `tooling/test/generatedCodeAudit.test.ts` and `test/openapi-drift-guards.test.ts`.
- **`.github/workflows/docs.yaml`** builds and deploys the Docusaurus site to GitHub Pages on push to `master` (and `workflow_dispatch`) using SHA-pinned actions, `persist-credentials: false`, `audit-trees`, and `npm ci --ignore-scripts`, publishing to <https://alpacahq.github.io/alpaca-trade-api-js/>.

## Assisted regeneration (agent helping a human run `npm run generate`)

The pipeline is interactive and has a few human-judgment gates. When assisting,
act as the **analyst between steps**: run observable previews, interpret each
output, recommend a decision, and let the human own the irreversible calls.

- **Division of labor.** Human owns: adopting a fetched spec as the new baseline,
  accepting API surface changes, and the final commit. Agent owns: running
  previews, classifying the spec diff, proposing overlay/template fixes, mapping
  orphaned exports to hand-written references, and verifying the byte-for-byte
  invariant.
- **Don't block on the prompt.** The confirm step reads stdin and will hang a
  non-interactive shell. Gather context non-interactively instead:
  - Preview live changes without writing: `npm run generate -- --dry-run --yes`
    (prints the spec diff, overlay projection, and projected orphan risks;
    `--dry-run` guards every write, and removed schemas/operations do not require
    an override in preview mode).
  - Reproduce/verify from pinned specs: `npm run generate:offline` then
    `git diff -- src/trading src/market-data`.
  - Iterate on one API: add `--target trading` or `--target market-data`.
  - Only run an adopting generation (`npm run generate`, or `... -- --yes`) after the human approves the diff. Interactive `npm run generate` is the normal maintainer flow: pre-codegen `specDiff` intentionally uses conservative OpenAPI rules (matching `alpaca-java`, flagging modified schema properties and modified operations beyond pure enum/composition widening as potentially breaking), so non-interactive `--yes` requires `--allow-breaking` (or its alias `--allow-breaking-spec-removals`) for most upstream modifications. In automated CI (`openapi-drift.yaml`), post-codegen `sdkApiDiff` is the authoritative TypeScript compatibility gate, and automation also uses `--keep-failed-adopt`, `--skip-safety-gate`, and `--report-dir <dir>` to retain candidate pins and emit machine-readable drift reports for draft PR triage.
- **Interpret each output and surface it.**
  - *Spec diff* (`schemas +/-/~`, `operations +/-`): classify additive vs
    breaking. Removed/renamed schemas or operations, or modified shapes on models
    the facade wraps, are potentially breaking — name them. Pure additions are
    low-risk.
  - *`OverlayDriftError … <op> <path>`*: an overlay target moved upstream. Locate
    where the field/parameter went in `tooling/specs/<api>.json` and propose the
    updated op in `tooling/overlays/<api>.patch.json`; re-run `--offline` to
    confirm.
  - *`removed stale …`*: a schema/operation disappeared; confirm it's intended and
    grep the symbol in hand-written code.
  - *Orphan report (`exports removed`)*: for each removed symbol, search
    `src/client.ts`, `src/orders.ts`, `src/marketDataShapes.ts`,
    `src/capabilities.ts`, `src/streaming/`, `src/index.ts`, `src/rest.ts`, and
    `scripts/api-reference/examples.ts`, and fix references before committing.
  - *Final `git status` on the trees*: the target is **no diff** except deliberate
    changes. Unexpected `apis/`/`models/` churn means a spec change was adopted —
    confirm it's intended and reflected in tests/ergonomics.
- **Failure playbook.**
  - *No JDK*: `brew install openjdk` (keg-only; the pipeline finds it).
  - *Non-empty diff after `--offline` with no spec change*: a template/overlay
    regression — reconcile the template/overlay, never the generated file.
  - *Safety gate fails (typecheck/lint/test/docs)*: a real regression; new API
    surface usually means new ergonomics, an out-of-date capability map
    (`src/capabilities.ts`), or stale docs.
- **After a successful adopt.** For new operations/models, consider ergonomic
  helpers on `TradingClient`/`MarketDataClient`/`OrdersApi` and keep
  `ergonomicCapabilities` (`src/capabilities.ts`) in sync. Commit the regenerated
  trees together with the updated `tooling/specs/*` and any `tooling/overlays/*`
  so the baseline stays reproducible.
