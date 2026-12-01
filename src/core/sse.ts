import { ApiError, FetchError } from "../errors";

export interface SseMessage<T> {
    data: T;
    event?: string;
    /** Effective SSE event id, including the empty string used to reset it. */
    id?: string;
    /** Most recent valid server-provided reconnection interval. */
    retry?: number;
}

export interface SseServer {
    url: string;
    description?: string;
}

export interface SseConnectionInfo {
    url: string;
    status: number;
    headers: Headers;
}

export type SseCloseReason = "eof" | "aborted" | "error";

export type SseDeserializationFailurePolicy = "skip" | "terminate";

export interface SseClosedInfo {
    reason: SseCloseReason;
    /**
     * Terminal parser, HTTP, or transport error, or a deserialization error
     * when `deserializationFailure` is `"terminate"` or
     * `maxConsecutiveEventFailures` is reached.
     */
    error?: unknown;
}

export interface SseReconnectOptions {
    /** Consecutive reconnect attempts without receiving an event. Default: unlimited. */
    maxAttempts?: number;
    /**
     * Reconnect attempts while opening the initial connection. Defaults to
     * `maxAttempts` when set, otherwise 2. Use `Infinity` for EventSource-like
     * unlimited initial retries.
     */
    maxInitialAttempts?: number;
    /** Maximum elapsed time in one reconnect cycle. Default: unlimited. */
    maxElapsedMs?: number;
    /** Initial client backoff when the server has not sent `retry:`. Default: 1000. */
    initialDelayMs?: number;
    /** Maximum reconnect delay. Default: 30000. */
    maxDelayMs?: number;
}

export interface SseReconnectEvent {
    attempt: number;
    delayMs: number;
    lastEventId?: string;
    error?: unknown;
}

export interface SseOptions extends RequestInit {
    signal?: AbortSignal | null;
    /**
     * Fetch overrides for SSE connection attempts. RequestInit fields are also
     * accepted directly for compatibility with the previously generated
     * method; nested values take precedence. When both locations provide an
     * AbortSignal, they are composed and either signal cancels the subscription.
     */
    requestInit?: RequestInit;
    /**
     * Deadline through validated successful response headers and, for non-2xx
     * responses, the bounded error-body read. Defaults to the configured REST
     * timeout; set to 0 to disable it.
     */
    connectTimeoutMs?: number;
    /**
     * Maximum time without response bytes in milliseconds. Generated Alpaca SSE
     * operations default to `45000` ms (matching Alpaca's 10s heartbeat cadence);
     * set to `0` or `Infinity` to disable silence detection.
     */
    idleTimeoutMs?: number;
    /** Maximum subscription lifetime; disabled by default. */
    maxDurationMs?: number;
    /** Override the operation server for this subscription. */
    basePath?: string;
    /** Select one of the operation-level OpenAPI servers. */
    serverIndex?: number;
    /** Enable/disable reconnect, or configure its limits and backoff. */
    reconnect?: boolean | SseReconnectOptions;
    /** Maximum decoded bytes in one SSE line. Default: 1 MiB. */
    maxLineBytes?: number;
    /** Maximum decoded bytes accumulated in one SSE event. Default: 1 MiB. */
    maxEventBytes?: number;
    /** Maximum non-2xx response body retained for typed errors. Default: 64 KiB. */
    maxErrorBodyBytes?: number;
    /**
     * How to handle an event whose JSON or model conversion fails.
     *
     * - `"skip"` (default): report the {@link SseDeserializationError} through
     *   {@link onEventFailure}, advance `lastEventId` past the skipped event,
     *   and keep the stream open for subsequent events.
     * - `"terminate"`: fail the subscription immediately with
     *   {@link SseDeserializationError} without advancing `lastEventId`.
     */
    deserializationFailure?: SseDeserializationFailurePolicy;
    /**
     * Optional circuit breaker for consecutive deserialization failures under
     * `deserializationFailure: "skip"`. When set to a positive integer `N`,
     * the subscription still invokes {@link onEventFailure} on the `N`th
     * consecutive failure, then terminates with that
     * {@link SseDeserializationError} without advancing `lastEventId` past the
     * `N`th failing event (unless `onEventFailure` synchronously closes the
     * subscription). The counter persists across reconnects and resets to `0`
     * when any valid event deserializes cleanly. Ignored when
     * `deserializationFailure` is `"terminate"`. Set to `Infinity` or leave
     * `undefined` for no consecutive-failure limit.
     */
    maxConsecutiveEventFailures?: number;
    onOpen?: (connection: SseConnectionInfo) => void;
    onComment?: (comment: string) => void;
    onReconnect?: (event: SseReconnectEvent) => void;
    /**
     * Synchronous non-terminal hook invoked when an event fails
     * deserialization under `deserializationFailure: "skip"` (the default).
     * Returned promises are not awaited before `lastEventId` advances; thrown
     * exceptions and rejected promises are swallowed so observability cannot
     * break the stream. Call `close()` synchronously inside the hook (or pass
     * `deserializationFailure: "terminate"`) to stop before `lastEventId`
     * advances.
     */
    onEventFailure?: (error: SseDeserializationError) => void;
}

export interface SseOperationMetadata {
    servers?: SseServer[];
    sandboxServerIndex?: number;
    reconnect?: boolean;
    bounded?: boolean;
    initialLastEventId?: string;
    /** Configured default header, below operation and per-call precedence. */
    configuredLastEventId?: string;
    /**
     * Wire query parameter names (for example `since`, `since_id`) that define
     * an initial stream cursor and must be stripped on reconnects when
     * `Last-Event-ID` resumes an unbounded stream.
     */
    initialCursorQueryParams?: readonly string[];
    /**
     * True when the initial request supplied at least one initial query cursor
     * (such as `since` or `since_id`), allowing pre-first-event recovery from
     * slow-consumer drops.
     */
    hasInitialQueryCursor?: boolean;
    /**
     * Operation-level default idle timeout in milliseconds when the caller
     * does not specify `options.idleTimeoutMs` (`0` or `Infinity` disables it).
     */
    defaultIdleTimeoutMs?: number;
}

export interface SseConnection {
    response: Response;
    url: string;
}

export type SseConnector = (
    lastEventId: string | undefined,
    signal: AbortSignal,
    isReconnect?: boolean,
) => Promise<SseConnection>;

/** Per-message context passed to {@link SseDataTransformer} for single-parse cursor extraction. */
export interface SseTransformContext {
    /** Record a payload-derived event id (used when the SSE frame omits an `id:` line). */
    setEventId(id: string): void;
}

export type SseDataTransformer<T> = (
    data: string,
    context?: SseTransformContext,
) => T;

/**
 * Ensure a parsed SSE `data:` JSON payload is a plain object before passing it
 * to generated `*FromJSON` converters, which otherwise return `null` or partial
 * records for non-object JSON tokens without throwing.
 */
export function requireSseJsonObject(parsed: unknown): Record<string, unknown> {
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new TypeError("SSE event data must be a JSON object");
    }
    return parsed as Record<string, unknown>;
}

const MAX_TIMEOUT_MS = 0x7fffffff;
const QUIET_STREAM_LIVENESS_MS = 5_000;

function isHeaderSafeByteString(value: string): boolean {
    for (let index = 0; index < value.length; index++) {
        const code = value.charCodeAt(index);
        if (code < 0x20 || code === 0x7f || code > 0xff) {
            return false;
        }
    }
    return true;
}

function trimHttpWhitespace(value: string): string {
    return value.replace(/^[\t ]+|[\t ]+$/g, "");
}

function isValidExtractedEventId(value: unknown): value is string {
    if (typeof value !== "string" || value.trim().length === 0) {
        return false;
    }
    return isHeaderSafeByteString(value);
}

function normalizeExplicitLastEventId(value: string): string {
    if (!isHeaderSafeByteString(value)) {
        throw new TypeError(
            "Invalid Last-Event-ID header value: must contain only printable Latin-1 characters",
        );
    }
    const trimmed = trimHttpWhitespace(value);
    return trimmed.length === 0 ? "" : trimmed;
}

export type ActivityEventV2DetailResolution =
    | { kind: "trd" }
    | { kind: "nta-variant"; variant: string }
    | { kind: "nta" }
    | { kind: "invalid" };

/**
 * Resolve the concrete `ActivityEventV2.details` schema expected for a given
 * `(activity_type, activity_subtype)` envelope pair, matching Alpaca's
 * `event-streaming` producer. Unmapped or future NTA clearing codes fall back
 * to `{ kind: "nta" }` (never `ActivityV2DetailTRD`).
 */
export function resolveActivityEventV2DetailVariant(
    activityType: unknown,
    activitySubtype: unknown,
): ActivityEventV2DetailResolution {
    if (typeof activityType !== "string" || activityType.length === 0) {
        return { kind: "invalid" };
    }
    if (
        activitySubtype !== undefined &&
        activitySubtype !== null &&
        typeof activitySubtype !== "string"
    ) {
        return { kind: "invalid" };
    }
    const type = activityType.toUpperCase();
    const subtype =
        typeof activitySubtype === "string"
            ? activitySubtype.toUpperCase()
            : "";

    switch (type) {
        case "TRD":
        case "FILL":
            return { kind: "trd" };
        case "ACATC":
            return { kind: "nta-variant", variant: "AcatcActivityV2" };
        case "ACATS":
            return { kind: "nta-variant", variant: "AcatsActivityV2" };
        case "CGD":
            if (subtype === "LTCG" || subtype === "STCG") {
                return { kind: "nta-variant", variant: "CGDActivityV2" };
            }
            return { kind: "nta" };
        case "CSW":
            return { kind: "nta-variant", variant: "CSWActivityV2" };
        case "DIV":
            switch (subtype) {
                case "CDIV":
                case "ROC":
                    return { kind: "nta-variant", variant: "CDIVActivityV2" };
                case "SDIV":
                    return { kind: "nta-variant", variant: "SDIVActivityV2" };
                case "SPD":
                    return { kind: "nta-variant", variant: "DIVSPDActivityV2" };
                default:
                    return { kind: "nta" };
            }
        case "DIVNRA":
            return { kind: "nta-variant", variant: "DIVNRAActivityV2" };
        case "DIVWH":
            return { kind: "nta-variant", variant: "DIVWHActivityV2" };
        case "FEE":
            return { kind: "nta-variant", variant: "FEEActivityV2" };
        case "FIMAT":
            return {
                kind: "nta-variant",
                variant: "FixedIncomeRedemptionActivityV2",
            };
        case "FOPT":
            return { kind: "nta-variant", variant: "FOPTActivityV2" };
        case "FXTRD":
            return { kind: "nta-variant", variant: "FXTRDActivityV2" };
        case "INT":
            if (subtype === "FI") {
                return {
                    kind: "nta-variant",
                    variant: "FixedIncomeInterestActivityV2",
                };
            }
            return { kind: "nta" };
        case "JNLC":
            return { kind: "nta-variant", variant: "JNLCActivityV2" };
        case "JNLS":
            return { kind: "nta-variant", variant: "JNLSActivityV2" };
        case "MA":
            return { kind: "nta-variant", variant: "MAActivityV2" };
        case "MEM":
            return { kind: "nta-variant", variant: "MEMActivityV2" };
        case "NC":
            return { kind: "nta-variant", variant: "NCActivityV2" };
        case "OCT":
            return { kind: "nta-variant", variant: "OCTActivityV2" };
        case "OPASN":
            return { kind: "nta-variant", variant: "OPASNActivityV2" };
        case "OPCA":
            switch (subtype) {
                case "DIV.CDIV":
                case "DIV.ROC":
                    return {
                        kind: "nta-variant",
                        variant: "OpcaCDIVActivityV2",
                    };
                case "DIV.SDIV":
                    return {
                        kind: "nta-variant",
                        variant: "OpcaSDIVActivityV2",
                    };
                case "CGD.LTCG":
                case "CGD.STCG":
                    return {
                        kind: "nta-variant",
                        variant: "OpcaCGDActivityV2",
                    };
                case "MA.CMA":
                case "MA.SMA":
                case "MA.SCMA":
                    return {
                        kind: "nta-variant",
                        variant: "OpcaMAActivityV2",
                    };
                case "NC.CNC":
                case "NC.SNC":
                case "NC.SCNC":
                    return {
                        kind: "nta-variant",
                        variant: "OpcaNCActivityV2",
                    };
                case "SPIN":
                    return {
                        kind: "nta-variant",
                        variant: "OpcaSPINActivityV2",
                    };
                case "SPLIT.FSPLIT":
                    return {
                        kind: "nta-variant",
                        variant: "OpcaFSPLITActivityV2",
                    };
                case "SPLIT.RSPLIT":
                    return {
                        kind: "nta-variant",
                        variant: "OpcaRSPLITActivityV2",
                    };
                case "SPLIT.USPLIT":
                    return {
                        kind: "nta-variant",
                        variant: "OpcaUSPLITActivityV2",
                    };
                default:
                    return { kind: "nta" };
            }
        case "OPCSH":
            return { kind: "nta-variant", variant: "OPCSHActivityV2" };
        case "OPEXC":
            return { kind: "nta-variant", variant: "OPEXCActivityV2" };
        case "OPEXP":
            return { kind: "nta-variant", variant: "OPEXPActivityV2" };
        case "OPTRD":
            return { kind: "nta-variant", variant: "OPTRDActivityV2" };
        case "REO":
            return { kind: "nta-variant", variant: "REOActivityV2" };
        case "REORG":
            if (subtype === "WRM") {
                return { kind: "nta-variant", variant: "WRMActivityV2" };
            }
            return { kind: "nta" };
        case "SPIN":
            return { kind: "nta-variant", variant: "SpinoffActivityV2" };
        case "SPLIT":
            switch (subtype) {
                case "FSPLIT":
                    return {
                        kind: "nta-variant",
                        variant: "ForwardSplitActivityV2",
                    };
                case "RSPLIT":
                    return {
                        kind: "nta-variant",
                        variant: "ReverseSplitActivityV2",
                    };
                case "USPLIT":
                    return {
                        kind: "nta-variant",
                        variant: "UnitSplitActivityV2",
                    };
                default:
                    return { kind: "nta" };
            }
        case "VOF":
            switch (subtype) {
                case "VDST":
                    return {
                        kind: "nta-variant",
                        variant: "RightsDistributionActivityV2",
                    };
                case "VRGT":
                    return {
                        kind: "nta-variant",
                        variant: "RightsSubscriptionElectionActivityV2",
                    };
                case "VTND":
                    return {
                        kind: "nta-variant",
                        variant: "TenderOfferActivityV2",
                    };
                case "VEXH":
                    return {
                        kind: "nta-variant",
                        variant: "ExchangeOfferActivityV2",
                    };
                case "VWRT":
                    return {
                        kind: "nta-variant",
                        variant: "WarrantExerciseElectionActivityV2",
                    };
                default:
                    return { kind: "nta" };
            }
        default:
            return { kind: "nta" };
    }
}

/**
 * Capture a header-safe, non-whitespace `event_id` string from a parsed SSE
 * JSON payload into {@link SseTransformContext} before generated model
 * conversion runs, enabling single-parse cursor tracking for servers that omit
 * SSE `id:` lines without letting corrupt payloads poison `Last-Event-ID`.
 */
export function captureSseJsonEventId(
    record: Record<string, unknown>,
    context?: SseTransformContext,
): Record<string, unknown> {
    const eventId = record.event_id;
    if (isValidExtractedEventId(eventId)) {
        context?.setEventId(eventId);
    }
    return record;
}

const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;
const DEFAULT_MAX_EVENT_BYTES = 1024 * 1024;
const DEFAULT_RECONNECT_DELAY_MS = 1000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
const DEFAULT_MAX_INITIAL_RECONNECT_ATTEMPTS = 2;
const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

function initialLastEventId(
    options: SseOptions,
    metadata: SseOperationMetadata,
): string | undefined {
    const nestedHeaders = new Headers(options.requestInit?.headers);
    if (nestedHeaders.has("Last-Event-ID")) {
        return normalizeExplicitLastEventId(
            nestedHeaders.get("Last-Event-ID") ?? "",
        );
    }
    const topLevelHeaders = new Headers(options.headers);
    if (topLevelHeaders.has("Last-Event-ID")) {
        return normalizeExplicitLastEventId(
            topLevelHeaders.get("Last-Event-ID") ?? "",
        );
    }
    if (metadata.initialLastEventId !== undefined) {
        return normalizeExplicitLastEventId(metadata.initialLastEventId);
    }
    if (metadata.configuredLastEventId !== undefined) {
        return normalizeExplicitLastEventId(metadata.configuredLastEventId);
    }
    return undefined;
}

export class SseProtocolError extends Error {
    override name = "SseProtocolError";
}

class SseServerCommentRetryError extends Error {
    override name = "SseServerCommentRetryError";
}

const SLOW_CONSUMER_DROP_COMMENT_RE =
    /^you are reading too slowly,\s*dropped (\d+) messages$/i;
const INTERNAL_SERVER_ERROR_COMMENT_RE = /^internal server error$/i;

function toTerminalSseError(error: unknown): unknown {
    if (error instanceof SseServerCommentRetryError) {
        return new SseProtocolError(error.message);
    }
    return error;
}

/**
 * Error raised when a complete SSE message cannot be parsed or converted to its
 * target model. Exposes the event metadata and underlying `cause`, without
 * embedding raw wire payloads.
 */
export class SseDeserializationError extends Error {
    override name = "SseDeserializationError";
    declare cause?: unknown;

    constructor(
        message: string,
        public eventId: string | undefined,
        public event: string | undefined,
        cause?: unknown,
    ) {
        super(message);
        if (cause !== undefined) {
            this.cause = cause;
        }
    }
}

interface ParsedSseMessage {
    data: string;
    event?: string;
    id?: string;
    hasExplicitId: boolean;
    retry?: number;
}

interface DeliveredSseMessage<T> {
    message: SseMessage<T>;
    hasOwnId: boolean;
}

interface ConnectionHealthState {
    openedAt: number;
    sawSustainedComment: boolean;
    sawUnprogressedEvent: boolean;
}

type ParserOutput =
    | { kind: "message"; message: ParsedSseMessage }
    | { kind: "comment"; comment: string }
    | { kind: "id"; id: string | undefined };

/**
 * Incremental WHATWG event-stream parser.
 *
 * Kept internal because the Node-20-compatible `eventsource-parser` release
 * resets the ID after every dispatch and cannot report data-less `id:` updates,
 * both of which break Last-Event-ID resumption.
 */
class EventStreamParser {
    private buffer = "";
    private firstChunk = true;
    private data = "";
    private hasData = false;
    private eventType = "";
    private eventBytes = 0;
    private _lastEventId: string | undefined;
    private pendingLastEventId: string | undefined;
    private hasExplicitId = false;
    private _retryMs: number | undefined;
    private readonly encoder = new TextEncoder();

    constructor(
        initialLastEventId: string | undefined,
        initialRetryMs: number | undefined,
        private readonly maxLineBytes: number,
        private readonly maxEventBytes: number,
    ) {
        this._lastEventId = initialLastEventId;
        this.pendingLastEventId = initialLastEventId;
        this._retryMs = initialRetryMs;
    }

    get lastEventId(): string | undefined {
        return this._lastEventId;
    }

    get retryMs(): number | undefined {
        return this._retryMs;
    }

    feed(chunk: string): ParserOutput[] {
        let next = chunk;
        if (this.firstChunk) {
            this.firstChunk = false;
            if (next.startsWith("\uFEFF")) next = next.slice(1);
        }
        this.buffer += next;
        const output: ParserOutput[] = [];

        while (true) {
            const line = this.takeLine();
            if (line === undefined) break;
            output.push(...this.processLine(line));
        }

        // A terminal CR is already a line delimiter; it is kept only until the
        // next chunk tells us whether it forms CRLF.
        const pendingLine = this.buffer.endsWith("\r")
            ? this.buffer.slice(0, -1)
            : this.buffer;
        if (this.byteLength(pendingLine) > this.maxLineBytes) {
            throw new SseProtocolError(
                `SSE line exceeded ${this.maxLineBytes} bytes`,
            );
        }
        return output;
    }

    /** EOF treats a terminal CR as a line ending, then discards incomplete data. */
    finish(): ParserOutput[] {
        const output = this.buffer.endsWith("\r") ? this.feed("\n") : [];
        this.buffer = "";
        this.data = "";
        this.hasData = false;
        this.eventType = "";
        this.eventBytes = 0;
        this.hasExplicitId = false;
        return output;
    }

    private takeLine(): string | undefined {
        for (let index = 0; index < this.buffer.length; index++) {
            const char = this.buffer[index];
            if (char !== "\r" && char !== "\n") continue;
            if (char === "\r" && index === this.buffer.length - 1) {
                return undefined;
            }
            const length =
                char === "\r" && this.buffer[index + 1] === "\n" ? 2 : 1;
            const line = this.buffer.slice(0, index);
            this.buffer = this.buffer.slice(index + length);
            if (this.byteLength(line) > this.maxLineBytes) {
                throw new SseProtocolError(
                    `SSE line exceeded ${this.maxLineBytes} bytes`,
                );
            }
            return line;
        }
        return undefined;
    }

    private processLine(line: string): ParserOutput[] {
        if (line === "") {
            // The WHATWG algorithm commits the event-ID buffer only when an
            // event block reaches its terminating blank line. This also allows
            // data-less `id:` blocks to update resumption state without letting
            // an interrupted event skip data that was never dispatched.
            this._lastEventId = this.pendingLastEventId;
            const hasExplicitId = this.hasExplicitId;
            this.hasExplicitId = false;
            if (!this.hasData) {
                this.eventType = "";
                return hasExplicitId
                    ? [{ kind: "id", id: this._lastEventId }]
                    : [];
            }
            const message: ParsedSseMessage = {
                data: this.data.endsWith("\n")
                    ? this.data.slice(0, -1)
                    : this.data,
                event: this.eventType || undefined,
                id: this._lastEventId,
                hasExplicitId,
                retry: this._retryMs,
            };
            this.data = "";
            this.hasData = false;
            this.eventType = "";
            this.eventBytes = 0;
            return [{ kind: "message", message }];
        }
        if (line.startsWith(":")) {
            const comment = line.startsWith(": ") ? line.slice(2) : line.slice(1);
            return [{ kind: "comment", comment }];
        }

        const separator = line.indexOf(":");
        const field = separator < 0 ? line : line.slice(0, separator);
        let value = separator < 0 ? "" : line.slice(separator + 1);
        if (value.startsWith(" ")) value = value.slice(1);

        switch (field) {
            case "data": {
                const addedBytes = this.byteLength(value) + 1;
                if (this.eventBytes + addedBytes > this.maxEventBytes) {
                    throw new SseProtocolError(
                        `SSE event exceeded ${this.maxEventBytes} bytes`,
                    );
                }
                this.hasData = true;
                this.eventBytes += addedBytes;
                this.data += `${value}\n`;
                break;
            }
            case "event":
                this.eventType = value;
                break;
            case "id":
                if (
                    value === "" ||
                    (value.trim().length > 0 && isHeaderSafeByteString(value))
                ) {
                    this.pendingLastEventId = value;
                    this.hasExplicitId = true;
                }
                break;
            case "retry":
                if (/^\d+$/.test(value)) this._retryMs = Number(value);
                break;
            default:
                // Unknown fields are ignored by the SSE processing model.
                break;
        }
        return [];
    }

    private byteLength(value: string): number {
        return this.encoder.encode(value).byteLength;
    }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    return (
        value !== null &&
        (typeof value === "object" || typeof value === "function") &&
        "then" in value &&
        typeof value.then === "function"
    );
}

function callback<T>(handler: ((value: T) => void) | undefined, value: T): void {
    if (!handler) return;
    try {
        const result: unknown = handler(value);
        if (isPromiseLike(result)) {
            result.then(undefined, () => {
                // Observability must never break transport.
            });
        }
    } catch {
        // Observability must never break transport.
    }
}

function abortReason(signal: AbortSignal): unknown {
    return (signal as AbortSignal & { reason?: unknown }).reason ??
        new DOMException("The operation was aborted.", "AbortError");
}

function cancellableSleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(abortReason(signal));
            return;
        }
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        const onAbort = (): void => {
            clearTimeout(timer);
            signal.removeEventListener("abort", onAbort);
            reject(abortReason(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

function reconnectConfig(
    options: SseOptions,
    metadata: SseOperationMetadata,
): SseReconnectOptions | undefined {
    if (options.reconnect === false) return undefined;
    if (options.reconnect === true) return {};
    if (typeof options.reconnect === "object") return options.reconnect;
    return metadata.reconnect ? {} : undefined;
}

function reconnectDelay(
    attempt: number,
    config: SseReconnectOptions,
    serverRetryMs: number | undefined,
    retryAfterMs: number | undefined,
): number {
    const cap = config.maxDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
    if (retryAfterMs !== undefined) return Math.min(Math.max(0, retryAfterMs), cap);
    const base = config.initialDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    if (serverRetryMs !== undefined) {
        const sanitizedServerRetry = Math.max(0, serverRetryMs);
        if (attempt <= 1) {
            return Math.min(sanitizedServerRetry, cap);
        }
        const exponential =
            sanitizedServerRetry >= base && sanitizedServerRetry > 0
                ? Math.min(
                      sanitizedServerRetry * 2 ** Math.max(0, attempt - 1),
                      cap,
                  )
                : Math.min(base * 2 ** Math.max(0, attempt - 2), cap);
        return Math.min(exponential * (0.8 + Math.random() * 0.4), cap);
    }
    const exponential = Math.min(base * 2 ** Math.max(0, attempt - 1), cap);
    return Math.min(exponential * (0.8 + Math.random() * 0.4), cap);
}

function retryable(error: unknown): boolean {
    if (error instanceof ApiError) return RETRYABLE_STATUSES.has(error.status);
    if (error instanceof FetchError) {
        const name = (error.cause as { name?: string } | undefined)?.name;
        return name !== "AbortError";
    }
    return false;
}

function closeBody(response: Response | undefined, reason?: unknown): void {
    if (!response?.body) return;
    try {
        void response.body.cancel(reason).catch(() => {});
    } catch {
        // Locked/custom streams are cancelled by their active reader.
    }
}

export class SseSubscription<T> implements AsyncIterable<T> {
    private readonly controller = new AbortController();
    private readonly callerAborts: Array<{
        signal: AbortSignal;
        listener: () => void;
    }> = [];
    private finalized = false;
    private ending = false;
    private durationTimer?: ReturnType<typeof setTimeout>;
    private consumed = false;
    private activeReader?: ReadableStreamDefaultReader<Uint8Array>;
    private activeReaderCancelled = false;
    private activeReaderCancellation?: Promise<void>;
    private activeConnectionController?: AbortController;
    private activeConnectionCleanup?: () => void;
    private initialConnection?: SseConnection;
    private _connection?: SseConnectionInfo;
    private _lastEventId?: string;
    private _serverRetryMs?: number;
    private consecutiveEventFailures = 0;

    private readonly closedResolve: (value: SseClosedInfo) => void;
    readonly closed: Promise<SseClosedInfo>;

    private constructor(
        private readonly connector: SseConnector,
        private readonly transformer: SseDataTransformer<T>,
        private readonly options: SseOptions,
        private readonly metadata: SseOperationMetadata,
    ) {
        this._lastEventId = initialLastEventId(options, metadata);
        let resolveClosed!: (value: SseClosedInfo) => void;
        this.closed = new Promise((resolve) => {
            resolveClosed = resolve;
        });
        this.closedResolve = resolveClosed;
        this.controller.signal.addEventListener(
            "abort",
            () => {
                const reason = abortReason(this.controller.signal);
                this.activeConnectionController?.abort(reason);
                this.activeReaderCancellation = this.cancelActiveReader(reason);
                if (!this.activeReader) {
                    closeBody(this.initialConnection?.response, reason);
                }
                if (!this.ending) {
                    this.finalize({ reason: "aborted" });
                }
            },
            { once: true },
        );

        const callerSignals = [
            options.requestInit?.signal,
            options.signal,
        ].filter(
            (signal, index, signals): signal is AbortSignal =>
                signal != null && signals.indexOf(signal) === index,
        );
        for (const callerSignal of callerSignals) {
            if (callerSignal.aborted) {
                this.controller.abort(abortReason(callerSignal));
                break;
            }
            const listener = () =>
                this.controller.abort(abortReason(callerSignal));
            callerSignal.addEventListener("abort", listener, { once: true });
            this.callerAborts.push({ signal: callerSignal, listener });
        }
        if (
            !this.finalized &&
            options.maxDurationMs &&
            options.maxDurationMs > 0
        ) {
            this.durationTimer = setTimeout(
                () =>
                    this.controller.abort(
                        new DOMException(
                            `SSE subscription exceeded ${options.maxDurationMs} ms`,
                            "TimeoutError",
                        ),
                    ),
                options.maxDurationMs,
            );
        }
    }

    static async open<T>(
        connector: SseConnector,
        transformer: SseDataTransformer<T>,
        options: SseOptions = {},
        metadata: SseOperationMetadata = {},
    ): Promise<SseSubscription<T>> {
        if (typeof options === "function") {
            throw new TypeError(
                "SSE methods no longer accept an InitOverrideFunction; pass SseOptions or RequestInit fields instead",
            );
        }
        if (
            options.deserializationFailure !== undefined &&
            options.deserializationFailure !== "skip" &&
            options.deserializationFailure !== "terminate"
        ) {
            throw new RangeError(
                `Invalid SSE deserializationFailure policy: ${String(options.deserializationFailure)}`,
            );
        }
        if (
            options.maxConsecutiveEventFailures !== undefined &&
            options.maxConsecutiveEventFailures !== Number.POSITIVE_INFINITY &&
            (
                !Number.isInteger(options.maxConsecutiveEventFailures) ||
                options.maxConsecutiveEventFailures < 1
            )
        ) {
            throw new RangeError(
                `Invalid SSE maxConsecutiveEventFailures: ${String(options.maxConsecutiveEventFailures)}`,
            );
        }
        if (
            options.idleTimeoutMs !== undefined &&
            options.idleTimeoutMs !== Number.POSITIVE_INFINITY &&
            (
                typeof options.idleTimeoutMs !== "number" ||
                Number.isNaN(options.idleTimeoutMs) ||
                options.idleTimeoutMs < 0 ||
                options.idleTimeoutMs > MAX_TIMEOUT_MS
            )
        ) {
            throw new RangeError(
                `Invalid SSE idleTimeoutMs: ${String(options.idleTimeoutMs)}`,
            );
        }
        const subscription = new SseSubscription(
            connector,
            transformer,
            options,
            metadata,
        );
        try {
            subscription.initialConnection =
                await subscription.connectInitially();
            subscription.setConnection(subscription.initialConnection);
            return subscription;
        } catch (error) {
            subscription.close(error);
            throw error;
        }
    }

    get connection(): SseConnectionInfo | undefined {
        return this._connection;
    }

    /**
     * Effective event ID through the most recently delivered or skipped
     * message.
     *
     * Parser lookahead never advances this past queued messages, and under
     * `deserializationFailure: "terminate"` a failed message does not advance
     * it. Under the default `"skip"` policy, a failed event's ID is committed
     * synchronously when `onEventFailure` returns (unless the callback
     * synchronously aborts the subscription). A completed data-less `id:`
     * block is committed after all earlier messages from the same input batch
     * have been processed.
     */
    get lastEventId(): string | undefined {
        return this._lastEventId;
    }

    get rawResponse(): Response | undefined {
        return this.initialConnection?.response;
    }

    messages(): AsyncIterable<SseMessage<T>> {
        return this.cancellableIterator(this.consumeMessages());
    }

    [Symbol.asyncIterator](): AsyncIterator<T> {
        return this.cancellableIterator(this.consumeData());
    }

    close(reason?: unknown): void {
        if (!this.controller.signal.aborted) {
            this.controller.abort(
                reason ?? new DOMException("SSE subscription closed", "AbortError"),
            );
        }
        this.finalize({ reason: "aborted" });
    }

    abort(reason?: unknown): void {
        this.close(reason);
    }

    private async *consumeData(): AsyncGenerator<T> {
        for await (const message of this.consumeMessages()) {
            yield message.data;
        }
    }

    private cancellableIterator<U>(
        iterator: AsyncIterator<U>,
    ): AsyncIterableIterator<U> {
        let started = false;
        let pending = 0;
        const track = async (
            operation: Promise<IteratorResult<U>>,
        ): Promise<IteratorResult<U>> => {
            pending += 1;
            try {
                return await operation;
            } finally {
                pending -= 1;
            }
        };
        return {
            next: () => {
                started = true;
                return track(iterator.next());
            },
            return: async (value?: unknown) => {
                if (!started || pending > 0) this.close();
                if (iterator.return) return iterator.return(value);
                return { value: value as U, done: true };
            },
            throw: async (error?: unknown) => {
                if (!started || pending > 0) this.close(error);
                if (iterator.throw) return iterator.throw(error);
                throw error;
            },
            [Symbol.asyncIterator]() {
                return this;
            },
        };
    }

    private async *consumeMessages(): AsyncGenerator<SseMessage<T>> {
        if (this.consumed) {
            throw new Error("An SSE subscription can only be consumed once");
        }
        this.consumed = true;

        let connection = this.initialConnection;
        this.initialConnection = undefined;
        let reconnectAttempt = 0;
        let reconnectStartedAt: number | undefined;
        let resumeCursorId: string | undefined;
        let terminalError: unknown;
        let failed = false;
        try {
            while (connection) {
                if (connection.response.status === 204) return;
                const health: ConnectionHealthState = {
                    openedAt: Date.now(),
                    sawSustainedComment: false,
                    sawUnprogressedEvent: false,
                };
                let madeDataProgress = false;
                let failure: unknown;
                try {
                    for await (const {
                        message,
                        hasOwnId,
                    } of this.readConnection(connection, health)) {
                        const madeProgress =
                            resumeCursorId === undefined ||
                            !hasOwnId ||
                            message.id === undefined ||
                            message.id !== resumeCursorId;
                        if (madeProgress) {
                            madeDataProgress = true;
                            reconnectAttempt = 0;
                            reconnectStartedAt = undefined;
                            resumeCursorId = undefined;
                        } else {
                            health.sawUnprogressedEvent = true;
                        }
                        yield message;
                    }
                    if (this.controller.signal.aborted) return;
                    if (this.metadata.bounded) return;
                } catch (error) {
                    if (this.controller.signal.aborted) return;
                    failure = error;
                    if (
                        this.metadata.bounded ||
                        error instanceof SseProtocolError ||
                        error instanceof SseDeserializationError
                    ) {
                        throw toTerminalSseError(error);
                    }
                }

                const reconnect = reconnectConfig(this.options, this.metadata);
                if (!reconnect) {
                    if (failure) throw toTerminalSseError(failure);
                    return;
                }

                const quietStreamWasHealthy =
                    !madeDataProgress &&
                    !health.sawUnprogressedEvent &&
                    health.sawSustainedComment;
                const receivedProgress =
                    madeDataProgress || quietStreamWasHealthy;
                if (quietStreamWasHealthy) {
                    reconnectAttempt = 0;
                    reconnectStartedAt = undefined;
                }

                const reconnectFailure =
                    failure ??
                    new SseProtocolError("SSE stream ended unexpectedly");

                if (!receivedProgress) reconnectAttempt += 1;
                else reconnectAttempt = 1;
                reconnectStartedAt ??= Date.now();
                if (
                    reconnect.maxAttempts !== undefined &&
                    reconnectAttempt > reconnect.maxAttempts
                ) {
                    throw toTerminalSseError(reconnectFailure);
                }
                if (
                    reconnect.maxElapsedMs !== undefined &&
                    Date.now() - reconnectStartedAt >= reconnect.maxElapsedMs
                ) {
                    throw toTerminalSseError(reconnectFailure);
                }

                let retryAfterMs: number | undefined;
                if (failure instanceof ApiError) retryAfterMs = failure.retryAfterMs;
                const delayMs = reconnectDelay(
                    reconnectAttempt,
                    reconnect,
                    this._serverRetryMs,
                    retryAfterMs,
                );
                if (
                    reconnect.maxElapsedMs !== undefined &&
                    delayMs >=
                        reconnect.maxElapsedMs -
                            (Date.now() - reconnectStartedAt)
                ) {
                    throw toTerminalSseError(reconnectFailure);
                }
                callback(this.options.onReconnect, {
                    attempt: reconnectAttempt,
                    delayMs,
                    lastEventId: this._lastEventId,
                    error: toTerminalSseError(failure),
                });
                await cancellableSleep(delayMs, this.controller.signal);

                resumeCursorId =
                    this._lastEventId !== undefined && this._lastEventId !== ""
                        ? this._lastEventId
                        : undefined;
                while (true) {
                    const remainingElapsedMs =
                        reconnect.maxElapsedMs !== undefined &&
                        Number.isFinite(reconnect.maxElapsedMs)
                            ? Math.max(
                                  0,
                                  reconnect.maxElapsedMs -
                                      (Date.now() - reconnectStartedAt),
                              )
                            : undefined;
                    try {
                        connection = await this.connect(
                            true,
                            remainingElapsedMs,
                        );
                        this.setConnection(connection);
                        break;
                    } catch (error) {
                        if (this.controller.signal.aborted) return;
                        if (!retryable(error)) throw error;
                        failure = error;
                        reconnectAttempt += 1;
                        if (
                            reconnect.maxAttempts !== undefined &&
                            reconnectAttempt > reconnect.maxAttempts
                        ) {
                            throw error;
                        }
                        if (
                            reconnect.maxElapsedMs !== undefined &&
                            Date.now() - reconnectStartedAt >=
                                reconnect.maxElapsedMs
                        ) {
                            throw error;
                        }
                        const nextDelayMs = reconnectDelay(
                            reconnectAttempt,
                            reconnect,
                            this._serverRetryMs,
                            error instanceof ApiError
                                ? error.retryAfterMs
                                : undefined,
                        );
                        if (
                            reconnect.maxElapsedMs !== undefined &&
                            nextDelayMs >=
                                reconnect.maxElapsedMs -
                                    (Date.now() - reconnectStartedAt)
                        ) {
                            throw error;
                        }
                        callback(this.options.onReconnect, {
                            attempt: reconnectAttempt,
                            delayMs: nextDelayMs,
                            lastEventId: this._lastEventId,
                            error,
                        });
                        await cancellableSleep(
                            nextDelayMs,
                            this.controller.signal,
                        );
                    }
                }
            }
        } catch (error) {
            if (!this.controller.signal.aborted) {
                terminalError = error;
                failed = true;
                throw error;
            }
        } finally {
            const wasAborted = this.controller.signal.aborted;
            if (!wasAborted) {
                this.ending = true;
                this.controller.abort(
                    new DOMException("SSE subscription ended", "AbortError"),
                );
            }
            await (this.activeReaderCancellation ?? this.cancelActiveReader());
            this.finalize(
                wasAborted
                    ? { reason: "aborted" }
                    : failed
                      ? { reason: "error", error: terminalError }
                      : { reason: "eof" },
            );
        }
    }

    private async *readConnection(
        connection: SseConnection,
        health: ConnectionHealthState,
    ): AsyncGenerator<DeliveredSseMessage<T>> {
        const body = connection.response.body;
        if (!body) {
            throw new SseProtocolError("SSE response did not include a body");
        }
        const reader = body.getReader();
        this.activeReader = reader;
        const parser = new EventStreamParser(
            this._lastEventId,
            this._serverRetryMs,
            this.options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
            this.options.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES,
        );
        const decoder = new TextDecoder();
        let completed = false;

        try {
            if (this.controller.signal.aborted) {
                await this.cancelActiveReader(
                    abortReason(this.controller.signal),
                );
                throw abortReason(this.controller.signal);
            }
            while (true) {
                const result = await this.readWithIdleTimeout(reader);
                if (result.done) break;
                const outputs = parser.feed(
                    decoder.decode(result.value, { stream: true }),
                );
                yield* this.processParserOutputs(outputs, parser, health);
                if (this.controller.signal.aborted) return;
            }
            if (this.controller.signal.aborted) return;
            const final = decoder.decode();
            if (final) {
                yield* this.processParserOutputs(
                    parser.feed(final),
                    parser,
                    health,
                );
                if (this.controller.signal.aborted) return;
            }
            yield* this.processParserOutputs(parser.finish(), parser, health);
            if (this.controller.signal.aborted) return;
            completed = true;
        } finally {
            if (!completed) await this.cancelActiveReader();
            this.activeReader = undefined;
            this.activeReaderCancelled = false;
            try {
                reader.releaseLock();
            } catch {
                // A cancelled custom reader may already have released its lock.
            }
            this.endConnectionSignal();
        }
    }

    private *processParserOutputs(
        outputs: ParserOutput[],
        parser: EventStreamParser,
        health: ConnectionHealthState,
    ): Generator<DeliveredSseMessage<T>> {
        const terminate = this.options.deserializationFailure === "terminate";
        const maxConsecutiveEventFailures =
            this.options.maxConsecutiveEventFailures;
        const reconnect = reconnectConfig(this.options, this.metadata);
        for (const output of outputs) {
            if (this.controller.signal.aborted) return;
            if (output.kind === "comment") {
                callback(this.options.onComment, output.comment);
                if (this.controller.signal.aborted) return;
                if (SLOW_CONSUMER_DROP_COMMENT_RE.test(output.comment)) {
                    const message = `SSE server reported dropped messages: ${output.comment}`;
                    const hasReplayCursor =
                        (this._lastEventId !== undefined &&
                            this._lastEventId !== "") ||
                        (this._lastEventId === undefined &&
                            Boolean(this.metadata.hasInitialQueryCursor));
                    if (
                        reconnect &&
                        !this.metadata.bounded &&
                        hasReplayCursor
                    ) {
                        throw new SseServerCommentRetryError(message);
                    }
                    throw new SseProtocolError(message);
                }
                if (INTERNAL_SERVER_ERROR_COMMENT_RE.test(output.comment)) {
                    const message = `SSE stream closed by server error comment: ${output.comment}`;
                    if (reconnect && !this.metadata.bounded) {
                        throw new SseServerCommentRetryError(message);
                    }
                    throw new SseProtocolError(message);
                }
                if (Date.now() - health.openedAt >= QUIET_STREAM_LIVENESS_MS) {
                    health.sawSustainedComment = true;
                }
                continue;
            }
            if (output.kind === "id") {
                this._lastEventId = output.id;
                continue;
            }
            let extractedEventId: string | undefined;
            const context: SseTransformContext = {
                setEventId(id: string) {
                    if (isValidExtractedEventId(id)) {
                        extractedEventId = id;
                    }
                },
            };
            let data: T;
            try {
                data = this.transformer(output.message.data, context);
            } catch (error) {
                const effectiveFailureId = output.message.hasExplicitId
                    ? output.message.id
                    : extractedEventId;
                const deserializationError = new SseDeserializationError(
                    "Failed to deserialize SSE event data",
                    effectiveFailureId,
                    output.message.event,
                    error,
                );
                if (terminate) {
                    throw deserializationError;
                }
                health.sawUnprogressedEvent = true;
                this.consecutiveEventFailures += 1;
                callback(this.options.onEventFailure, deserializationError);
                if (this.controller.signal.aborted) return;
                if (
                    maxConsecutiveEventFailures !== undefined &&
                    this.consecutiveEventFailures >= maxConsecutiveEventFailures
                ) {
                    throw deserializationError;
                }
                if (output.message.hasExplicitId) {
                    this._lastEventId = output.message.id;
                } else if (extractedEventId !== undefined) {
                    this._lastEventId = extractedEventId;
                }
                this._serverRetryMs = output.message.retry;
                continue;
            }
            const hasOwnId =
                output.message.hasExplicitId || extractedEventId !== undefined;
            const effectiveId = output.message.hasExplicitId
                ? output.message.id
                : extractedEventId ?? this._lastEventId;
            this.consecutiveEventFailures = 0;
            this._lastEventId = effectiveId;
            this._serverRetryMs = output.message.retry;
            yield {
                message: {
                    data,
                    event: output.message.event,
                    id: effectiveId,
                    retry: output.message.retry,
                },
                hasOwnId,
            };
        }
        if (this.controller.signal.aborted) return;
        this._serverRetryMs = parser.retryMs;
    }

    private readWithIdleTimeout(
        reader: ReadableStreamDefaultReader<Uint8Array>,
    ): Promise<ReadableStreamReadResult<Uint8Array>> {
        const idleTimeoutMs =
            this.options.idleTimeoutMs ?? this.metadata.defaultIdleTimeoutMs;
        if (
            !idleTimeoutMs ||
            !Number.isFinite(idleTimeoutMs) ||
            idleTimeoutMs <= 0
        ) {
            return reader.read();
        }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                const error = new DOMException(
                    `SSE connection was idle for ${idleTimeoutMs} ms`,
                    "TimeoutError",
                );
                this.activeConnectionController?.abort(error);
                void this.cancelActiveReader(error);
                reject(error);
            }, idleTimeoutMs);
            reader.read().then(
                (value) => {
                    clearTimeout(timer);
                    resolve(value);
                },
                (error) => {
                    clearTimeout(timer);
                    reject(error);
                },
            );
        });
    }

    private async connect(
        isReconnect = false,
        maxConnectMs?: number,
    ): Promise<SseConnection> {
        const connectionController = new AbortController();
        this.activeConnectionController = connectionController;
        const onAbort = (): void =>
            connectionController.abort(abortReason(this.controller.signal));
        if (this.controller.signal.aborted) onAbort();
        else
            this.controller.signal.addEventListener("abort", onAbort, {
                once: true,
            });
        this.activeConnectionCleanup = () =>
            this.controller.signal.removeEventListener("abort", onAbort);
        if (connectionController.signal.aborted) {
            const reason = abortReason(connectionController.signal);
            this.endConnectionSignal();
            throw reason;
        }
        let budgetTimer: ReturnType<typeof setTimeout> | undefined;
        let budgetTimedOut = false;
        let budgetError: DOMException | undefined;
        const effectiveBudgetMs =
            maxConnectMs !== undefined && Number.isFinite(maxConnectMs)
                ? Math.min(Math.max(0, maxConnectMs), MAX_TIMEOUT_MS)
                : undefined;
        if (effectiveBudgetMs !== undefined) {
            if (effectiveBudgetMs === 0) {
                budgetTimedOut = true;
                budgetError = new DOMException(
                    "SSE reconnect elapsed-time budget exceeded",
                    "TimeoutError",
                );
                connectionController.abort(budgetError);
                this.endConnectionSignal();
                throw new FetchError(
                    budgetError,
                    "The request was aborted",
                );
            }
            budgetTimer = setTimeout(() => {
                budgetTimedOut = true;
                budgetError = new DOMException(
                    "SSE reconnect elapsed-time budget exceeded",
                    "TimeoutError",
                );
                connectionController.abort(budgetError);
            }, effectiveBudgetMs);
        }
        try {
            const connection = await this.awaitConnection(
                this.connector(
                    this._lastEventId,
                    connectionController.signal,
                    isReconnect,
                ),
                connectionController.signal,
            );
            if (budgetTimer !== undefined) {
                clearTimeout(budgetTimer);
                budgetTimer = undefined;
            }
            return connection;
        } catch (error) {
            if (budgetTimer !== undefined) {
                clearTimeout(budgetTimer);
                budgetTimer = undefined;
            }
            this.endConnectionSignal();
            if (
                budgetTimedOut &&
                !this.controller.signal.aborted &&
                !(error instanceof FetchError)
            ) {
                throw new FetchError(
                    budgetError ??
                        new DOMException(
                            "SSE reconnect elapsed-time budget exceeded",
                            "TimeoutError",
                        ),
                    "The request was aborted",
                );
            }
            throw error;
        }
    }

    private awaitConnection(
        operation: Promise<SseConnection>,
        signal: AbortSignal,
    ): Promise<SseConnection> {
        if (signal.aborted) {
            void operation.then(
                (connection) =>
                    closeBody(connection.response, abortReason(signal)),
                () => {},
            );
            return Promise.reject(abortReason(signal));
        }
        return new Promise((resolve, reject) => {
            let settled = false;
            const cleanup = (): void =>
                signal.removeEventListener("abort", onAbort);
            const onAbort = (): void => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(abortReason(signal));
            };
            signal.addEventListener("abort", onAbort, { once: true });
            operation.then(
                (connection) => {
                    cleanup();
                    if (settled) {
                        closeBody(connection.response, abortReason(signal));
                        return;
                    }
                    settled = true;
                    resolve(connection);
                },
                (error) => {
                    cleanup();
                    if (settled) return;
                    settled = true;
                    reject(error);
                },
            );
        });
    }

    private async connectInitially(): Promise<SseConnection> {
        const reconnect = reconnectConfig(this.options, this.metadata);
        if (!reconnect) return this.connect();

        let attempt = 0;
        let startedAt: number | undefined;
        const maxInitialAttempts =
            reconnect.maxInitialAttempts ??
            reconnect.maxAttempts ??
            DEFAULT_MAX_INITIAL_RECONNECT_ATTEMPTS;
        while (true) {
            const remainingElapsedMs =
                startedAt !== undefined &&
                reconnect.maxElapsedMs !== undefined &&
                Number.isFinite(reconnect.maxElapsedMs)
                    ? Math.max(
                          0,
                          reconnect.maxElapsedMs - (Date.now() - startedAt),
                      )
                    : undefined;
            try {
                return await this.connect(false, remainingElapsedMs);
            } catch (error) {
                if (this.controller.signal.aborted) {
                    throw abortReason(this.controller.signal);
                }
                if (!retryable(error)) {
                    throw error;
                }
                startedAt ??= Date.now();
                attempt += 1;
                if (attempt > maxInitialAttempts) {
                    throw error;
                }
                if (
                    reconnect.maxElapsedMs !== undefined &&
                    Date.now() - startedAt >= reconnect.maxElapsedMs
                ) {
                    throw error;
                }
                const delayMs = reconnectDelay(
                    attempt,
                    reconnect,
                    this._serverRetryMs,
                    error instanceof ApiError ? error.retryAfterMs : undefined,
                );
                if (
                    reconnect.maxElapsedMs !== undefined &&
                    delayMs >=
                        reconnect.maxElapsedMs - (Date.now() - startedAt)
                ) {
                    throw error;
                }
                callback(this.options.onReconnect, {
                    attempt,
                    delayMs,
                    lastEventId: this._lastEventId,
                    error,
                });
                await cancellableSleep(delayMs, this.controller.signal);
            }
        }
    }

    private endConnectionSignal(): void {
        if (
            this.activeConnectionController &&
            !this.activeConnectionController.signal.aborted
        ) {
            this.activeConnectionController.abort(
                new DOMException("SSE connection ended", "AbortError"),
            );
        }
        this.activeConnectionCleanup?.();
        this.activeConnectionCleanup = undefined;
        this.activeConnectionController = undefined;
    }

    private setConnection(connection: SseConnection): void {
        this._connection = {
            url: connection.url,
            status: connection.response.status,
            headers: connection.response.headers,
        };
        callback(this.options.onOpen, this._connection);
    }

    private async cancelActiveReader(reason?: unknown): Promise<void> {
        if (!this.activeReader || this.activeReaderCancelled) return;
        const reader = this.activeReader;
        this.activeReaderCancelled = true;
        try {
            await reader.cancel(reason);
        } catch {
            // Cancellation is best-effort for custom stream implementations.
        }
    }

    private cleanup(): void {
        this.endConnectionSignal();
        if (this.durationTimer !== undefined) {
            clearTimeout(this.durationTimer);
            this.durationTimer = undefined;
        }
        for (const { signal, listener } of this.callerAborts) {
            signal.removeEventListener("abort", listener);
        }
        this.callerAborts.length = 0;
    }

    private finalize(info: SseClosedInfo): void {
        if (this.finalized) return;
        this.finalized = true;
        this.cleanup();
        this.closedResolve(info);
    }
}

export class SSEApiResponse<T> {
    private constructor(
        public raw: Response,
        private readonly subscription: SseSubscription<T>,
    ) {}

    static async open<T>(
        connector: SseConnector,
        transformer: SseDataTransformer<T>,
        options: SseOptions = {},
        metadata: SseOperationMetadata = {},
    ): Promise<SSEApiResponse<T>> {
        const subscription = await SseSubscription.open(
            connector,
            transformer,
            options,
            metadata,
        );
        const initial = subscription.rawResponse;
        if (!initial) {
            subscription.close();
            throw new SseProtocolError("SSE initial response is unavailable");
        }
        return new SSEApiResponse(initial, subscription);
    }

    async value(): Promise<SseSubscription<T>> {
        return this.subscription;
    }
}
