---
"@alpacahq/alpaca-trade-api": minor
---

Adopt the latest Trading and Market Data specifications. Add event-contract order and position fields, good-till-date orders, overnight calendar session times, legacy deprecated `dateStart`/`dateEnd` portfolio-history parameters (prefer `start`/`end`), and new market and exchange codes. Tighten `CryptoTrade.tks` to the `CryptoTakerSide` enum and `StockTrade.u` to the `StockTradeUpdate` enum. `GET /v3/clock` is unchanged except that the shared `Phase` enum now includes `overnight`. Order builders and `orders.submit()` keep `eventOutcome` and `expiresAt`.
