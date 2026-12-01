import {
    Alpaca,
    type AccessTokenProvider,
    type AlpacaClientOptions,
    type Auction,
    type DailyAuctions,
    marketData,
    type SseDeserializationError,
    type SseDeserializationFailurePolicy,
    type SseOptions,
    type SseSubscription,
    type SseTransformContext,
    TimeFrame,
    type trading,
} from "@alpacahq/alpaca-trade-api/rest";

const accessToken: AccessTokenProvider = async () => "token";
const options: AlpacaClientOptions = {
    keyId: "key",
    secret: "secret",
    credentials: "include",
    redirect: "error",
};
const oauthOptions: AlpacaClientOptions = { accessToken };
const client = new Alpaca(options);
const values: [Auction?, DailyAuctions?] = [];
const policy: SseDeserializationFailurePolicy = "skip";
const transformContext: SseTransformContext = { setEventId: () => {} };
const sseOptions: SseOptions = {
    reconnect: false,
    deserializationFailure: policy,
    maxConsecutiveEventFailures: 5,
    onEventFailure: (error: SseDeserializationError) => {
        const cause: unknown = error.cause;
        void cause;
    },
};
const events: Promise<SseSubscription<trading.ActivityEventV2>> =
    client.trading.events.subscribeToActivitiesSSE({}, sseOptions);
const ergonomicEvents: Promise<SseSubscription<trading.ActivityEventV2>> =
    client.trading.subscribeActivities({}, sseOptions);
const stockV3Bars: Promise<Record<string, marketData.StockV3Bar[]>> =
    client.marketData.collectStockV3BarsBySymbol({
        feed: marketData.StockV3HistoricalFeed.Xetr,
        symbols: ["SAP:XETR"],
        timeframe: TimeFrame.Day,
        start: "2026-01-01",
    });

void client;
void oauthOptions;
void transformContext;
void events;
void ergonomicEvents;
void stockV3Bars;
void values;
