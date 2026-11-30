import {
    Alpaca,
    type AccessTokenProvider,
    type Auction,
    type DailyAuctions,
    marketData,
    TimeFrame,
    type trading,
} from "@alpacahq/alpaca-trade-api";

const accessToken: AccessTokenProvider = async () => "token";
const client = new Alpaca({ keyId: "key", secret: "secret" });
const oauthClient = new Alpaca({ accessToken });
const values: [Auction?, DailyAuctions?] = [];
const closeAllPositions: () => Promise<
    trading.PositionClosedResponse[]
> = () => client.trading.closeAllPositions();
const actions = client.marketData.subscribeCorporateActions(
    {},
    { reconnect: false },
);
const stockV3Bars: Promise<Record<string, marketData.StockV3Bar[]>> =
    client.marketData.collectStockV3BarsBySymbol({
        feed: marketData.StockV3HistoricalFeed.Xetr,
        symbols: ["SAP:XETR"],
        timeframe: TimeFrame.Day,
        start: "2026-01-01",
    });

void actions;
void closeAllPositions;
void client;
void oauthClient;
void stockV3Bars;
void values;
