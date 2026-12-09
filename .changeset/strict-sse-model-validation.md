---
"@alpacahq/alpaca-trade-api": patch
---

Enforce strict runtime validation across generated Trading activity and Market Data corporate-action SSE models (`x-ts-strict-sse-model`), rejecting missing required fields, wrong scalar or array types, invalid date/timestamp strings, `null` on required non-nullable dates/timestamps, invalid enum values, and malformed nested `ca`, `details`, and `asset` payloads with `SseDeserializationError` and field-specific `TypeError` causes instead of delivering partially populated objects with `Invalid Date` or `undefined` properties (optional and nullable date/timestamp fields continue to accept `null`). Also validates `ActivityEventV2.details` deterministically against the envelope's `(activity_type, activity_subtype)` pair across `ActivityV2DetailTRD` and all 45 `ActivityV2DetailNTA` schemas while preserving forward-compatible fallback for unrecognized non-trade activity subtypes with a valid `system_date`.
