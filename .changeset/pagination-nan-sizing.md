---
"@alpacahq/alpaca-trade-api": patch
---

Normalize `NaN` sizes and concurrency limits to `1` in `pagination.chunk` and `pagination.mapConcurrent` so invalid numeric inputs no longer drop items or skip workers silently.
