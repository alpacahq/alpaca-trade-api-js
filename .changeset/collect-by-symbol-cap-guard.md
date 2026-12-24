---
"@alpacahq/alpaca-trade-api": patch
---

Guard `maxPerSymbol` in `collectBySymbol`: throw `RangeError` for negative values and return `{}` immediately without fetching when `maxPerSymbol` is `0`, matching `collect` and `collectCursor`.
