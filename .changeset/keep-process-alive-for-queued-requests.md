---
"@alpacahq/alpaca-trade-api": patch
---

Keep the Node process alive while `RateLimiter` still has queued requests, so a script running with `timeoutMs: 0` no longer exits before they are sent.
