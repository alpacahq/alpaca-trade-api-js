import {
    Alpaca,
    type AccessTokenProvider,
    type AlpacaClientOptions,
    type Auction,
    type DailyAuctions,
    marketData,
    type SseSubscription,
    TimeFrame,
    trading,
} from "@alpacahq/alpaca-trade-api";

const options: AlpacaClientOptions = {
    keyId: "key",
    secret: "secret",
    credentials: "same-origin",
    redirect: "manual",
};
const accessToken: AccessTokenProvider = async () => "token";
const oauthOptions: AlpacaClientOptions = { accessToken };
const transport: trading.ConfigurationParameters = {
    credentials: "include",
    redirect: "error",
};
const travelRuleInfo: trading.TravelRuleInfo = {
    beneficiaryIsSelfHosted: true,
    beneficiaryGivenName: "Ada",
    beneficiaryFamilyName: "Lovelace",
};
// @ts-expect-error Travel Rule requests require destination and identity fields.
const invalidTravelRuleInfo: trading.TravelRuleInfo = {};
const client = new Alpaca(options);
const values: [Auction?, DailyAuctions?] = [];
const activities: Promise<SseSubscription<trading.ActivityEventV2>> =
    client.trading.subscribeActivities({}, { reconnect: false });
const closeAllPositions: () => Promise<
    trading.PositionClosedResponse[]
> = () => client.trading.closeAllPositions();
const stocksV3: marketData.StockV3Api = client.marketData.stocksV3;
const stockV3Bars: Promise<Record<string, marketData.StockV3Bar[]>> =
    client.marketData.collectStockV3BarsBySymbol({
        feed: marketData.StockV3HistoricalFeed.Xetr,
        symbols: ["SAP:XETR"],
        timeframe: TimeFrame.Day,
        start: "2026-01-01",
    });
declare const stockV3Bar: marketData.StockV3Bar;
const stockV3Timestamp: string = stockV3Bar.t;
const activityFilter: trading.ActivityTypeFilter =
    trading.ActivityTypeFilter.Trans;

void client;
void oauthOptions;
void activities;
void activityFilter;
void closeAllPositions;
void invalidTravelRuleInfo;
void stockV3Bars;
void stockV3Timestamp;
void stocksV3;
void transport;
void travelRuleInfo;
void values;
