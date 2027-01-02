---
"@alpacahq/alpaca-trade-api": patch
---

Reset `RateLimiter`'s refill baseline when the wall clock steps backward, and throw a `RangeError` for non-finite `maxRequests` or `intervalMs` values instead of stalling queued callers.
