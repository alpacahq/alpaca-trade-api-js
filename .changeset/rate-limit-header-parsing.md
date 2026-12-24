---
"@alpacahq/alpaca-trade-api": patch
---

Ignore blank, whitespace-only, and non-finite `X-RateLimit-*` and `Retry-After` response headers instead of coercing them to `0`, `1970-01-01`, `Infinity`, or `Invalid Date`.
