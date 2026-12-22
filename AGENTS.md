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

Releases and `CHANGELOG.md` are managed with [Changesets](https://github.com/changesets/changesets).
Changelog entries are **human-authored**, decoupled from commit messages — every
SDK-consumer-facing change ships with a changeset file describing it and its
semver bump.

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
- Before the first OIDC release runs, repository and npm administrators must pre-create the `npm-publish` GitHub Environment with "Selected branches and tags" restricted solely to branch `master` (do not configure human Required Reviewers or wait timers on `npm-publish`, since merging `"chore: version packages"` is the human gate and holding `publish` in `Waiting` widens the `concurrency` pending-queue window) and configure the matching GitHub Actions Trusted Publisher on `npmjs.com` (`alpacahq/alpaca-trade-api-js`, workflow `release.yaml`, and explicit environment `npm-publish`). Once OIDC publishing is verified, disallow legacy publish tokens on `npmjs.com` and delete the retired `NPM_KEY` repository secret.
- If `publish` uploads a version to npm and `reconcile` encounters a transient GitHub API error while creating the tag or release, recover using **"Re-run failed jobs"** rather than **"Re-run all jobs"** (`"Re-run failed jobs"` re-runs only `reconcile` outside `npm-publish`, whereas `"Re-run all jobs"` re-runs `select-mode`, sees the version already on npm, and exits `mode: "none"`). If a `"chore: version packages"` workflow run is ever cancelled in the `concurrency` pending queue by a subsequent push, click **"Re-run all jobs"** on that cancelled `"chore: version packages"` workflow run to publish the reviewed release commit.

### Automated release flow on `master`

Releases are automated by GitHub Actions:

- **`.github/workflows/release.yaml`** runs on every push to `master` via [`changesets/action`](https://github.com/changesets/action) v2 split into five least-privilege jobs (`select-mode`, `version`, `pack`, `publish`, `reconcile`). When unreleased changesets exist, `version` opens or updates the **"chore: version packages"** PR (bumping `package.json` and `CHANGELOG.md`). Merging that PR causes `pack` to verify the `npm-publish` environment's `master`-only deployment-branch policy and release preflight invariants (version-bump provenance, no `latest` dist-tag downgrade, and no conflicting pre-existing `v<version>` tag) before `publish` starts, install dependencies with `npm ci --ignore-scripts`, build, run `npm run verify:package`, and pack the tarball without `id-token` access; `publish` (`contents: read`, `id-token: write`) to re-verify the `npm-publish` environment policy and publish the pre-packed tarball from the `npm-publish` GitHub Environment to the **`latest`** dist-tag via npm **Trusted Publishing** (`push-git-tags: false`, `create-github-releases: false`, `NPM_CONFIG_PROVENANCE: "true"`, no static `NPM_KEY` secret); and `reconcile` (`contents: write`, no `id-token`, zero `npm ci` / `node_modules` execution) to verify the live npm SLSA v1.0 provenance attestation (with bounded propagation backoff) and deterministically create and verify the `v<version>` git tag (pinned to `github.sha`) and GitHub Release.
- **`.github/workflows/ci.yaml`** runs on PRs and pushes to `master`: typecheck,
  lint, test, build; a docs build (`onBrokenLinks: "throw"`); and a
  regeneration-invariant job that runs `npm run generate:offline` and asserts the
  generated trees are byte-for-byte unchanged (`git diff --exit-code`).
- **`.github/workflows/docs.yaml`** builds and deploys the Docusaurus site to
  GitHub Pages on push to `master` (and `workflow_dispatch`), publishing to
  <https://alpacahq.github.io/alpaca-trade-api-js/>.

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
  - Only run an adopting generation (`npm run generate`, or `… -- --yes`) after
    the human approves the diff. Non-interactive real adoption with any removed
    schema or operation is blocked before spec writes unless the explicit
    `--allow-breaking-spec-removals` flag is supplied.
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
