# @alpacahq/alpaca-trade-api

## 6.3.5

### Patch Changes

- [#400](https://github.com/alpacahq/alpaca-trade-api-js/pull/400) [`2505761`](https://github.com/alpacahq/alpaca-trade-api-js/commit/25057615eee3d9d57aba554bace351daace31cbd) Thanks [@Tyagiquamar](https://github.com/Tyagiquamar)! - Preserve `FetchError` timeout and abort errors when a response deadline fires before body consumption begins.

## 6.3.4

### Patch Changes

- [#408](https://github.com/alpacahq/alpaca-trade-api-js/pull/408) [`6dffd32`](https://github.com/alpacahq/alpaca-trade-api-js/commit/6dffd32d8e60d5a9217d017fa8efb28cb92924c6) Thanks [@Shubham0523](https://github.com/Shubham0523)! - Keep the Node process alive while `RateLimiter` still has queued requests, so a script running with `timeoutMs: 0` no longer exits before they are sent.

## 6.3.3

### Patch Changes

- [#409](https://github.com/alpacahq/alpaca-trade-api-js/pull/409) [`32f9024`](https://github.com/alpacahq/alpaca-trade-api-js/commit/32f90242867ff5b5e688790761c94130271a2ba3) Thanks [@Tyagiquamar](https://github.com/Tyagiquamar)! - Ignore blank, whitespace-only, and non-finite `X-RateLimit-*` and `Retry-After` response headers instead of coercing them to `0`, `1970-01-01`, `Infinity`, or `Invalid Date`.

## 6.3.2

### Patch Changes

- [#410](https://github.com/alpacahq/alpaca-trade-api-js/pull/410) [`39708ef`](https://github.com/alpacahq/alpaca-trade-api-js/commit/39708eff9fe14fc11056fa1feb490cc7aff6d613) Thanks [@Tyagiquamar](https://github.com/Tyagiquamar)! - Guard `maxPerSymbol` in `collectBySymbol`: throw `RangeError` for negative values and return `{}` immediately without fetching when `maxPerSymbol` is `0`, matching `collect` and `collectCursor`.

## 6.3.1

### Patch Changes

- [#401](https://github.com/alpacahq/alpaca-trade-api-js/pull/401) [`8e9cb2c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/8e9cb2cf4b0c58ffe46681e6e129d2070bb1b84c) Thanks [@Tyagiquamar](https://github.com/Tyagiquamar)! - Resolve `TradingClient.submitAndWait` immediately when `postOrder` returns an order already in a terminal state.

## 6.3.0

### Minor Changes

- [#389](https://github.com/alpacahq/alpaca-trade-api-js/pull/389) [`e43b76e`](https://github.com/alpacahq/alpaca-trade-api-js/commit/e43b76e6acce97003b9ec44ecbae56cc181e15cc) Thanks [@Azein](https://github.com/Azein)! - Enforce strict runtime validation across generated Trading activity and Market Data corporate-action SSE models (`x-ts-strict-sse-model`), rejecting missing required fields, wrong scalar or array types, invalid date/timestamp strings, `null` on required non-nullable dates/timestamps, invalid enum values, and malformed nested `ca`, `details`, and `asset` payloads with `SseDeserializationError` and field-specific `TypeError` causes instead of delivering partially populated objects with `Invalid Date` or `undefined` properties (optional and nullable date/timestamp fields continue to accept `null`). Also validates `ActivityEventV2.details` deterministically against the envelope's `(activity_type, activity_subtype)` pair across `ActivityV2DetailTRD` and all 45 `ActivityV2DetailNTA` schemas while preserving forward-compatible fallback for unrecognized non-trade activity subtypes with a valid `system_date`.

## 6.2.0

### Minor Changes

- [#391](https://github.com/alpacahq/alpaca-trade-api-js/pull/391) [`37b1c49`](https://github.com/alpacahq/alpaca-trade-api-js/commit/37b1c496c07db00ecdd8ed95b27a56390da4cf69) Thanks [@carlostasada](https://github.com/carlostasada)! - Adopt the latest Trading and Market Data specifications. Add event-contract order and position fields, good-till-date orders, overnight calendar session times, legacy deprecated `dateStart`/`dateEnd` portfolio-history parameters (prefer `start`/`end`), and new market and exchange codes. Tighten `CryptoTrade.tks` to the `CryptoTakerSide` enum and `StockTrade.u` to the `StockTradeUpdate` enum. `GET /v3/clock` is unchanged except that the shared `Phase` enum now includes `overnight`. Order builders and `orders.submit()` keep `eventOutcome` and `expiresAt`.

## 6.1.0

### Minor Changes

- [#388](https://github.com/alpacahq/alpaca-trade-api-js/pull/388) [`897b8a8`](https://github.com/alpacahq/alpaca-trade-api-js/commit/897b8a87d264fa06d44bf548960ed36592607a41) Thanks [@Azein](https://github.com/Azein)! - Keep SSE subscriptions alive across invalid JSON, non-object JSON payloads, and unrecognized discriminated union variants by default (`deserializationFailure: "skip"`), reporting each `SseDeserializationError` through a new non-terminal `onEventFailure` callback and advancing `lastEventId` past the skipped event instead of terminating the stream. Also adds an opt-in `maxConsecutiveEventFailures` circuit breaker, adds typed `lastEventId` request parameter parity on Trading `subscribeActivities` / `subscribeToActivitiesSSE`, extracts JSON `event_id` cursors when SSE `id:` lines are omitted, strips initial `since` / `since_id` query parameters on active `Last-Event-Id` reconnects, defaults `idleTimeoutMs` to `45_000` ms on generated Alpaca SSE operations to detect silent half-open sockets (`0` or `Infinity` disables it), clamps in-flight reconnect attempts to `maxElapsedMs`, escalates backoff across repeated failed reconnect attempts even after `retry: 0`, preserves retry budgets across sustained quiet-stream heartbeat recycles, rejects exhausted unbounded clean-EOF reconnects with `SseProtocolError`, and handles Alpaca server slow-consumer drop and internal-error comment frames (auto-reconnecting from the pre-gap cursor on live streams when a replay cursor exists with inclusive-replay livelock protection, and failing closed with `SseProtocolError` on cursorless, bounded, or non-reconnecting streams). Existing 6.0 callers should note that deserialization failures no longer reject `for await` iteration by default (wire `onEventFailure` to log, metric, or alert on skipped events, or pass `deserializationFailure: "terminate"` to restore strict fail-closed termination without advancing `lastEventId`), and that unbounded streams with finite `maxAttempts` / `maxElapsedMs` now reject with `SseProtocolError` rather than resolving clean EOF when retries are exhausted.

## 6.0.0

### Major Changes

- [#375](https://github.com/alpacahq/alpaca-trade-api-js/pull/375) [`5528e62`](https://github.com/alpacahq/alpaca-trade-api-js/commit/5528e62ea4a2c209d4fe91173d58323f7ffd7ebe) Thanks [@Azein](https://github.com/Azein)! - Adopt the latest Trading and Market Data specifications. This major release removes Forex from the public generated SDK surface and removes the sunset crypto-transfer creation operation, moves generated clock operations into `CalendarApi`, adds international-stock v3 endpoints with facade pagination helpers, and updates generated request, response, enum, nullability, and activity contracts. See the [5.x to 6.0 migration guide](./MIGRATION_V6.md) for required application changes.

## 5.0.1

### Patch Changes

- [#373](https://github.com/alpacahq/alpaca-trade-api-js/pull/373) [`4ded85b`](https://github.com/alpacahq/alpaca-trade-api-js/commit/4ded85b73a08c80b89fac7e2a7eb3abcf28761db) Thanks [@Tyagiquamar](https://github.com/Tyagiquamar)! - Return an empty array without fetching when `pagination.collect` or `pagination.collectCursor` is called with `maxItems: 0`, and throw a `RangeError` when `maxItems` is negative.

## 5.0.0

### Major Changes

- [#340](https://github.com/alpacahq/alpaca-trade-api-js/pull/340) [`82f27d9`](https://github.com/alpacahq/alpaca-trade-api-js/commit/82f27d9123f71a0755956c8958be8f21145028a7) Thanks [@Azein](https://github.com/Azein)! - Regenerate the SDK from the latest Trading and Market Data OpenAPI
  specifications.
  
  **Breaking contract updates.** Remove the upstream crypto perpetual-futures and
  index-value APIs and their ergonomic helpers. Replace generated order,
  option-contract, corporate-announcement, position-close response,
  activity-detail, and tokenization-issuer types with their current named
  schemas. Adopt corrected asset, option-contract, portfolio-history, and
  activity field types, including optional options-activity `groupId` values, the
  new `REO` reorganization code, the clarified `REORG`/`WRM` worthless-removal
  classification, and null-safe required primitive arrays.
  
  **New APIs and streaming.** Add Travel Rule VASP/update operations,
  tokenization-mint `idempotencyKey` support, and corporate-actions SSE. Replace
  broken buffered SSE array methods with typed, cancellable, resumable async
  streams, and add first-class `trading.subscribeActivities` and
  `marketData.subscribeCorporateActions` facade helpers with refreshable OAuth
  providers.
  
  **Reliability and migration support.** Bound asynchronous REST credential
  resolution and request preparation by the configured request timeout and caller
  cancellation. Ship a migration index plus a focused 4.x-to-5.0 codemod for safe
  generated-contract rewrites and manual-review diagnostics.

## 4.0.4

### Patch Changes

- [#336](https://github.com/alpacahq/alpaca-trade-api-js/pull/336) [`8c7b809`](https://github.com/alpacahq/alpaca-trade-api-js/commit/8c7b809d3ad732390ee05f0d6e41454454c2ecb9) Thanks [@Azein](https://github.com/Azein)! - Normalize unexpected null market-data response maps to empty objects.

## 4.0.3

### Patch Changes

- [#330](https://github.com/alpacahq/alpaca-trade-api-js/pull/330) [`42ce6ac`](https://github.com/alpacahq/alpaca-trade-api-js/commit/42ce6ac2e1e346784dc4de575e054ccdb2d239c1) Thanks [@Azein](https://github.com/Azein)! - Detailed workflows and the curated API reference now live on the documentation site while README focuses on Node.js setup and compatibility. The package now includes comprehensive `LLMS.md` guidance for coding agents, with an equivalent installable Agent Skill. The v3-to-v4 codemod now correctly migrates `getOrderByClientId`, and package verification checks links in every shipped Markdown document.

## 4.0.2

### Patch Changes

- [#310](https://github.com/alpacahq/alpaca-trade-api-js/pull/310) [`23057a0`](https://github.com/alpacahq/alpaca-trade-api-js/commit/23057a0e2072c01c952a225164732eec84dff933) Thanks [@jaketrimble](https://github.com/jaketrimble)! - Surface the crypto trade taker side on stream trades: `mapTrade` now maps the wire's `tks` field to `StreamTrade.takerSide` ("B"/"S", crypto only). Previously the field was dropped by the stream mapper even though the v1beta3 crypto stream delivers it and the REST `CryptoTrade` path already exposed it.

## 4.0.1

### Patch Changes

- [#298](https://github.com/alpacahq/alpaca-trade-api-js/pull/298) [`5344968`](https://github.com/alpacahq/alpaca-trade-api-js/commit/5344968b63617c11d3332e167626e4a471e331fc) Thanks [@Azein](https://github.com/Azein)! - Update installation and migration documentation to use the stable 4.x release instead of the alpha channel.

## 4.0.0

### Major Changes

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Complete TypeScript rewrite (alpha). New unified `Alpaca` client for the Trading and Market Data APIs with typed errors, retry/timeout/rate limiting, pagination helpers, ergonomic order builders, and real-time streaming. Dual ESM+CJS build with edge/worker/deno export conditions. Requires Node >= 20.

### Minor Changes

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Added imbalances stream channel + validateConnection

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Preserve full precision for market-data identifiers and extend `timestampRaw` coverage, all additively:

  - **Lossless 64-bit stream ids.** The market-data WebSocket now decodes trade/news ids as exact values and exposes them as strings alongside the numeric field: `idRaw` on trades and cancel-errors, `originalIdRaw`/`correctedIdRaw` on corrections, and `idRaw` on news. This prevents precision loss for ids beyond `2^53`; other numeric fields remain a plain `number`.
  - **`timestampRaw` on more canonical shapes.** New `getIndexValues` and `getStockAuctions` accessors return canonical `IndexValue` / `DailyAuctions` shapes that carry the full-precision `timestampRaw` (per auction print), matching `Bar`/`Trade`/`Quote`.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Preserve full precision for 64-bit trade ids on the REST side, matching the live stream:

  - **Lossless market-data JSON.** The market-data REST transport now parses response bodies losslessly, so integer ids beyond `2^53` (in practice crypto trade ids) no longer lose precision. The trading transport is unaffected.
  - **`idRaw` on REST canonical trades.** `getStockTrades`/`getCryptoTrades` (and their `*For` variants) now expose an exact `idRaw?: string` alongside the convenient `id: number` — identical to the WebSocket stream, so ids backfilled over REST match live ones. Use `idRaw` to compare, store, or key on an id.
  - **Raw-model note (behavioral).** On the raw generated models an id past `2^53` (a crypto trade `.i`) now surfaces as a `string` at runtime rather than a lossy `number`, even though the generated type says `number`. Prefer the canonical accessors, or read the raw `.i` as the exact string. Stock/option ids, news ids, sizes, volumes, and counts are unaffected.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Market-data timestamps now carry an additive `timestampRaw` (RFC-3339, nanosecond precision) alongside the existing millisecond `timestamp: Date`, on both the WebSocket stream and the REST canonical `Bar`/`Trade`/`Quote` shapes. Fixes the v3 nanosecond-truncation issue ([#250](https://github.com/alpacahq/alpaca-trade-api-js/issues/250)) without any breaking changes.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Harden HTTP redirect handling to prevent credential leakage. Requests now
  default to `redirect: "error"`, so a `3xx` redirect fails fast instead of being
  followed. Alpaca's APIs never redirect, and following one off-host would forward
  the `APCA-API-KEY-ID`/`APCA-API-SECRET-KEY` headers to the redirect target —
  unlike `Authorization`, custom headers are not stripped on a cross-origin
  redirect, so this closes a secret-leak vector. A new `redirect` option (client
  option and `Configuration` parameter; per-call `initOverrides.redirect` still
  wins) lets you opt back into `"follow"` when fronting the API with a redirecting
  proxy.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Bring the REST transport to parity with the Alpaca Java client's resilience and
  response surfaces:

  - **Retry observability.** The `retry` config now accepts `onRetry` and
    `onGiveUp` hooks, each fired with a `RetryEvent`
    (`{ method, url, attempt, maxRetries, delayMs, status?, error? }`): `status`
    for status-based retries, `error` for transient network-error retries.
    `onRetry` fires before each delayed retry; `onGiveUp` fires once when a
    retryable failure exhausts all attempts. They are pure observability hooks —
    exceptions thrown from a listener are swallowed so they can never break a
    request.
  - **Typed response-with-headers.** New `withResponse(...)` helper wraps any
    generated `*Raw` call and returns a typed `AlpacaApiResponse<T>`
    (`{ data, status, headers, rateLimit }`), so successful calls can expose the
    HTTP status, response headers, and parsed `X-RateLimit-*` metadata alongside
    the deserialized body.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Bring the real-time streaming layer to parity with the Alpaca Java client:

  - **Awaitable authentication.** Streams now expose `whenAuthenticated()`,
    `waitForAuthentication(timeoutMs?)`, and `waitForAuthenticationResult(timeoutMs?)`,
    resolving with a typed `StreamAuthResult` (`STREAM_AUTH_STATUS` of authenticated,
    server_rejected, closed, or timeout — server rejections include the error code).
  - **Reconnect lifecycle events.** New `reconnecting` (1-based attempt count) and
    `reconnected` (fired after re-auth and re-subscribe) events, with `onReconnecting`
    / `onReconnected` helpers — distinct from the first connect.
  - **Listener isolation + executor offload.** A throwing listener can no longer
    break the stream's protocol, re-subscription, or reconnect handling; a new
    `callbackExecutor` option offloads listener work off the socket thread.
  - **Custom market-data stream URL.** Market-data streams accept an optional `url`
    to route through a proxy/custom host (mirrors the trading stream), bypassing the
    sandbox guard when set.
  - **Subscription validation + production-only guard.** Blank/non-string subscription
    symbols are rejected, and crypto/news streams reject `sandbox` (no sandbox endpoint
    exists); the client `sandbox` flag is no longer applied to crypto/news factories.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Refresh the Trading API models from the latest Alpaca OpenAPI spec. This is an
  additive, non-breaking update: new `AssetClass` values (`crypto_perp`,
  `treasury`, `corporate`, `global_equity`, `us_index`, `us_equity_chain`), new
  `OptionContractType`, `OptionContractStyle`, `LocateStatus`, `AssetAttribute`,
  and `CryptoChain` types, plus additional fields on `Account`,
  `AccountConfigurations`, `OptionContract`, `Exchange`, `Locate`, and related
  models. No operations were added, removed, or renamed.

### Patch Changes

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Return only the requested symbol from single-symbol market-data helpers and stop
  all pagination helpers safely when any token or cursor is revisited.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Honor explicitly selected key credentials ahead of environment OAuth while
  preserving explicit and environment-only OAuth authentication.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Apply a fresh timeout to every request attempt across rate limiting, middleware,
  fetch, and body reads while preserving caller cancellation through retry backoff.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Keep the REST runtime and declarations free of Node, WebSocket, and msgpack
  requirements for strict Node/no-DOM and edge consumers; align REST-only exports;
  and ship the migration guide plus a binding- and flow-safe v3-to-v4 codemod.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Refresh the generated clients from Alpaca's published OpenAPI specs: add
  tokenization-request lookups, a dedicated watchlist-create input, locate-request
  idempotency keys, and more smart-router destinations; mark crypto withdrawals
  deprecated; and remove withdrawn fixed-income reference and trading
  crypto-perpetual beta endpoints.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Identify the SDK family, package version, and actual Node, Bun, or Deno
  execution runtime in the default User-Agent header.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Isolate logging and metrics callback failures so observability cannot reject a
  successful API request or replace its original error.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Make order submission safer by forwarding stable client order IDs, preventing
  automatic placement retries, and reconciling ambiguous `submitAndWait`
  placements by client ID.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`9301d5c`](https://github.com/alpacahq/alpaca-trade-api-js/commit/9301d5cf70db5a2b61bb89d0e7b60d8c483de4d8) Thanks [@Azein](https://github.com/Azein)! - Scope WebSocket events, disconnects, pings, and keepalive timers to their
  originating connection; surface malformed/decode/mapper and trading protocol
  errors without crashing; and report reconnect only after auth and
  re-subscription dispatch.

## 4.0.0-alpha.3

### Minor Changes

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`41f05d1`](https://github.com/alpacahq/alpaca-trade-api-js/commit/41f05d13969849050483df78cdc6d4ea85b679c3) Thanks [@Azein](https://github.com/Azein)! - Preserve full precision for 64-bit trade ids on the REST side, matching the live stream:

  - **Lossless market-data JSON.** The market-data REST transport now parses response bodies losslessly, so integer ids beyond `2^53` (in practice crypto trade ids) no longer lose precision. The trading transport is unaffected.
  - **`idRaw` on REST canonical trades.** `getStockTrades`/`getCryptoTrades` (and their `*For` variants) now expose an exact `idRaw?: string` alongside the convenient `id: number` — identical to the WebSocket stream, so ids backfilled over REST match live ones. Use `idRaw` to compare, store, or key on an id.
  - **Raw-model note (behavioral).** On the raw generated models an id past `2^53` (a crypto trade `.i`) now surfaces as a `string` at runtime rather than a lossy `number`, even though the generated type says `number`. Prefer the canonical accessors, or read the raw `.i` as the exact string. Stock/option ids, news ids, sizes, volumes, and counts are unaffected.

## 4.0.0-alpha.2

### Minor Changes

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`8fe1d2a`](https://github.com/alpacahq/alpaca-trade-api-js/commit/8fe1d2a072b9c88e08ca0121fcdd814506b4c7b7) Thanks [@Azein](https://github.com/Azein)! - Preserve full precision for market-data identifiers and extend `timestampRaw` coverage, all additively:

  - **Lossless 64-bit stream ids.** The market-data WebSocket now decodes trade/news ids as exact values and exposes them as strings alongside the numeric field: `idRaw` on trades and cancel-errors, `originalIdRaw`/`correctedIdRaw` on corrections, and `idRaw` on news. This prevents precision loss for ids beyond `2^53`; other numeric fields remain a plain `number`.
  - **`timestampRaw` on more canonical shapes.** New `getIndexValues` and `getStockAuctions` accessors return canonical `IndexValue` / `DailyAuctions` shapes that carry the full-precision `timestampRaw` (per auction print), matching `Bar`/`Trade`/`Quote`.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`8fe1d2a`](https://github.com/alpacahq/alpaca-trade-api-js/commit/8fe1d2a072b9c88e08ca0121fcdd814506b4c7b7) Thanks [@Azein](https://github.com/Azein)! - Market-data timestamps now carry an additive `timestampRaw` (RFC-3339, nanosecond precision) alongside the existing millisecond `timestamp: Date`, on both the WebSocket stream and the REST canonical `Bar`/`Trade`/`Quote` shapes. Fixes the v3 nanosecond-truncation issue ([#250](https://github.com/alpacahq/alpaca-trade-api-js/issues/250)) without any breaking changes.

## 4.0.0-alpha.1

### Minor Changes

- Added imbalances stream channel + validateConnection

## 4.0.0-alpha.0

### Major Changes

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`acb1837`](https://github.com/alpacahq/alpaca-trade-api-js/commit/acb18371ba01ca55076f3427f9d3048223f0cc5e) Thanks [@Azein](https://github.com/Azein)! - Complete TypeScript rewrite (alpha). New unified `Alpaca` client for the Trading and Market Data APIs with typed errors, retry/timeout/rate limiting, pagination helpers, ergonomic order builders, and real-time streaming. Dual ESM+CJS build with edge/worker/deno export conditions. Requires Node >= 20.

### Minor Changes

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`7a1ce54`](https://github.com/alpacahq/alpaca-trade-api-js/commit/7a1ce549ac553220a383f2d9bd13de3634d10894) Thanks [@Azein](https://github.com/Azein)! - Harden HTTP redirect handling to prevent credential leakage. Requests now
  default to `redirect: "error"`, so a `3xx` redirect fails fast instead of being
  followed. Alpaca's APIs never redirect, and following one off-host would forward
  the `APCA-API-KEY-ID`/`APCA-API-SECRET-KEY` headers to the redirect target —
  unlike `Authorization`, custom headers are not stripped on a cross-origin
  redirect, so this closes a secret-leak vector. A new `redirect` option (client
  option and `Configuration` parameter; per-call `initOverrides.redirect` still
  wins) lets you opt back into `"follow"` when fronting the API with a redirecting
  proxy.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`7a1ce54`](https://github.com/alpacahq/alpaca-trade-api-js/commit/7a1ce549ac553220a383f2d9bd13de3634d10894) Thanks [@Azein](https://github.com/Azein)! - Bring the REST transport to parity with the Alpaca Java client's resilience and
  response surfaces:

  - **Retry observability.** The `retry` config now accepts `onRetry` and
    `onGiveUp` hooks, each fired with a `RetryEvent`
    (`{ method, url, attempt, maxRetries, delayMs, status?, error? }`): `status`
    for status-based retries, `error` for transient network-error retries.
    `onRetry` fires before each delayed retry; `onGiveUp` fires once when a
    retryable failure exhausts all attempts. They are pure observability hooks —
    exceptions thrown from a listener are swallowed so they can never break a
    request.
  - **Typed response-with-headers.** New `withResponse(...)` helper wraps any
    generated `*Raw` call and returns a typed `AlpacaApiResponse<T>`
    (`{ data, status, headers, rateLimit }`), so successful calls can expose the
    HTTP status, response headers, and parsed `X-RateLimit-*` metadata alongside
    the deserialized body.

- [#295](https://github.com/alpacahq/alpaca-trade-api-js/pull/295) [`415f0e5`](https://github.com/alpacahq/alpaca-trade-api-js/commit/415f0e57a8a07817148bb2fd8fcd716bf07b985f) Thanks [@Azein](https://github.com/Azein)! - Bring the real-time streaming layer to parity with the Alpaca Java client:

  - **Awaitable authentication.** Streams now expose `whenAuthenticated()`,
    `waitForAuthentication(timeoutMs?)`, and `waitForAuthenticationResult(timeoutMs?)`,
    resolving with a typed `StreamAuthResult` (`STREAM_AUTH_STATUS` of authenticated,
    server_rejected, closed, or timeout — server rejections include the error code).
  - **Reconnect lifecycle events.** New `reconnecting` (1-based attempt count) and
    `reconnected` (fired after re-auth and re-subscribe) events, with `onReconnecting`
    / `onReconnected` helpers — distinct from the first connect.
  - **Listener isolation + executor offload.** A throwing listener can no longer
    break the stream's protocol, re-subscription, or reconnect handling; a new
    `callbackExecutor` option offloads listener work off the socket thread.
  - **Custom market-data stream URL.** Market-data streams accept an optional `url`
    to route through a proxy/custom host (mirrors the trading stream), bypassing the
    sandbox guard when set.
  - **Subscription validation + production-only guard.** Blank/non-string subscription
    symbols are rejected, and crypto/news streams reject `sandbox` (no sandbox endpoint
    exists); the client `sandbox` flag is no longer applied to crypto/news factories.
