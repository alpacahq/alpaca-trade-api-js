import type {
    AlpacaClientOptions,
    SseDeserializationError,
    SseDeserializationFailurePolicy,
    SseOptions,
    SseTransformContext,
    trading,
} from "@alpacahq/alpaca-trade-api";

const options: AlpacaClientOptions = {
    credentials: "omit",
    redirect: "follow",
};
const configuration: trading.ConfigurationParameters = {
    credentials: "same-origin",
    redirect: "manual",
};
const policy: SseDeserializationFailurePolicy = "terminate";
const transformContext: SseTransformContext = { setEventId: () => {} };
const sseOptions: SseOptions = {
    deserializationFailure: policy,
    maxConsecutiveEventFailures: 3,
    onEventFailure: (error: SseDeserializationError) => {
        const cause: unknown = error.cause;
        void cause;
    },
};

void options;
void configuration;
void transformContext;
void sseOptions;
