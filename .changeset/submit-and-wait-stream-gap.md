---
"@alpacahq/alpaca-trade-api": patch
---

Settle `submitAndWait` when the order finished while the trading stream was reconnecting, by looking the order up again instead of waiting until `timeoutMs`.
