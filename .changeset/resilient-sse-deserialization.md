---
"@alpacahq/alpaca-trade-api": minor
---

Keep SSE subscriptions alive across malformed or unknown-variant events by default (`deserializationFailure: "skip"`), reporting each `SseDeserializationError` through a new non-terminal `onEventFailure` callback and advancing `lastEventId` past the skipped event instead of terminating the stream. Existing 6.0 callers should note that deserialization failures no longer reject `for await` iteration by default: wire `onEventFailure` to log, metric, or alert on skipped events, or pass `deserializationFailure: "terminate"` to restore strict fail-closed termination without advancing `lastEventId`.
