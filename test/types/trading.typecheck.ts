import {
    type TradingClient,
    trading,
} from "../../src";

declare const client: TradingClient;

client.accountActivities.getAccountActivities({
    activityTypes: [
        trading.ActivityTypeFilter.Fill,
        trading.ActivityTypeFilter.Trans,
    ],
});

client.accountActivities.getAccountActivitiesByActivityType({
    activityType: trading.ActivityTypeFilter.Misc,
});

client.portfolioHistory.getAccountPortfolioHistory({
    start: "2026-01-01",
    end: "2026-01-31",
    timeframe: trading.PortfolioHistoryTimeframe._1D,
});

function inspectClosePositionBody(
    body: trading.PositionClosedResponseBody,
): string | undefined {
    if (trading.instanceOfClosePositionError(body)) {
        const code: number = body.code;
        return `${code}: ${body.message}`;
    }

    const order: trading.Order = body;
    return order.id;
}

void inspectClosePositionBody;
