import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
    FetchError,
    SSEApiResponse,
    SseDeserializationError,
    SseProtocolError,
    type SseSubscription,
} from '../src/trading';
import { Alpaca } from '../src/client';
import * as trading from '../src/trading';
import * as marketData from '../src/market-data';

function chunkedResponse(chunks: Array<string | Uint8Array>, onCancel?: () => void): Response {
    const encoder = new TextEncoder();
    return new Response(
        new ReadableStream<Uint8Array>({
            start(controller) {
                for (const chunk of chunks) {
                    controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
                }
                controller.close();
            },
            cancel() {
                onCancel?.();
            },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
    );
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
    const values: T[] = [];
    for await (const value of iterable) values.push(value);
    return values;
}

describe('typed SSE subscription', () => {
    it('parses fragmented framing, comments, persistent ids, empty-id reset, and retry', async () => {
        const comments: string[] = [];
        const bytes = new TextEncoder().encode(
            ': heartbeat\r\nid: evt-1\r\n\r\ndata: first\r\n\r\nid:\ndata: second\n\nretry: 1500\ndata: third\n\n',
        );
        const response = chunkedResponse([
            bytes.slice(0, 3),
            bytes.slice(3, 17),
            bytes.slice(17, 38),
            bytes.slice(38),
        ]);
        const raw = await SSEApiResponse.open(
            async () => ({ response, url: 'https://stream.example.test/events' }),
            (data) => data,
            { reconnect: false, onComment: (comment) => comments.push(comment) },
        );
        const stream = await raw.value();
        const messages = [];
        for await (const message of stream.messages()) messages.push(message);

        expect(comments).toEqual(['heartbeat']);
        expect(messages).toEqual([
            { data: 'first', id: 'evt-1', retry: undefined, event: undefined },
            { data: 'second', id: '', retry: undefined, event: undefined },
            { data: 'third', id: '', retry: 1500, event: undefined },
        ]);
        expect(stream.lastEventId).toBe('');
    });

    it('joins multiline data and preserves split UTF-8 code points', async () => {
        const bytes = new TextEncoder().encode('event: update\ndata: hello\ndata: 🌍\n\n');
        const globe = bytes.indexOf(0xf0);
        const response = chunkedResponse([
            bytes.slice(0, globe + 1),
            bytes.slice(globe + 1, globe + 3),
            bytes.slice(globe + 3),
        ]);
        const raw = await SSEApiResponse.open(
            async () => ({ response, url: 'https://stream.example.test/events' }),
            (data) => data,
            { reconnect: false },
        );

        await expect(collect((await raw.value()).messages())).resolves.toEqual([
            {
                data: 'hello\n🌍',
                event: 'update',
                id: undefined,
                retry: undefined,
            },
        ]);
    });

    it('handles a BOM, unknown fields, and CR-only framing at EOF', async () => {
        const response = chunkedResponse([
            '\uFEFFunknown: ignored\rdata: cr-only\r\r',
        ]);
        const raw = await SSEApiResponse.open(
            async () => ({ response, url: 'https://stream.example.test/events' }),
            (data) => data,
            { reconnect: false },
        );

        await expect(collect(await raw.value())).resolves.toEqual(['cr-only']);
    });

    it('applies skip and terminate deserialization policies during trailing EOF flush', async () => {
        const failures: SseDeserializationError[] = [];
        const skipped = await SSEApiResponse.open(
            async () => ({
                response: chunkedResponse(['id: tail-bad\rdata: not-json\r\r']),
                url: 'https://stream.example.test/events',
            }),
            (data) => JSON.parse(data),
            {
                reconnect: false,
                onEventFailure: (error) => failures.push(error),
            },
        );
        const skippedStream = await skipped.value();

        await expect(collect(skippedStream)).resolves.toEqual([]);
        await expect(skippedStream.closed).resolves.toEqual({ reason: 'eof' });
        expect(skippedStream.lastEventId).toBe('tail-bad');
        expect(failures.map((error) => error.eventId)).toEqual(['tail-bad']);

        const terminated = await SSEApiResponse.open(
            async () => ({
                response: chunkedResponse(['id: tail-bad\rdata: not-json\r\r']),
                url: 'https://stream.example.test/events',
            }),
            (data) => JSON.parse(data),
            {
                reconnect: false,
                deserializationFailure: 'terminate',
            },
        );
        const terminatedStream = await terminated.value();

        await expect(collect(terminatedStream)).rejects.toBeInstanceOf(
            SseDeserializationError,
        );
        expect(terminatedStream.lastEventId).toBeUndefined();
    });

    it('skips malformed events by default, reports via onEventFailure, commits the skipped id, and continues without reconnecting', async () => {
        const failures: SseDeserializationError[] = [];
        const cursorsDuringFailure: Array<string | undefined> = [];
        let stream!: SseSubscription<{ n: number }>;
        const connector = vi.fn(async () => ({
            response: chunkedResponse([
                'id: evt-1\ndata: {"n":1}\n\n' +
                    'id: poison\nevent: malformed\ndata: not-json\n\n' +
                    'id: evt-2\ndata: {"n":2}\n\n',
            ]),
            url: 'https://stream.example.test/events',
        }));
        const raw = await SSEApiResponse.open(
            connector,
            (data) => JSON.parse(data) as { n: number },
            {
                reconnect: { initialDelayMs: 0, maxAttempts: 1 },
                onEventFailure: (error) => {
                    cursorsDuringFailure.push(stream.lastEventId);
                    failures.push(error);
                },
            },
            { reconnect: true, bounded: true },
        );
        stream = await raw.value();

        await expect(collect(stream)).resolves.toEqual([{ n: 1 }, { n: 2 }]);
        await expect(stream.closed).resolves.toEqual({ reason: 'eof' });
        expect(connector).toHaveBeenCalledOnce();
        expect(stream.lastEventId).toBe('evt-2');
        expect(cursorsDuringFailure).toEqual(['evt-1']);
        expect(failures).toHaveLength(1);
        expect(failures[0]).toBeInstanceOf(SseDeserializationError);
        expect(failures[0]?.eventId).toBe('poison');
        expect(failures[0]?.event).toBe('malformed');
        expect(failures[0]?.cause).toBeInstanceOf(SyntaxError);
        const withoutCause = new SseDeserializationError('msg', 'id', 'ev');
        expect(
            Object.getOwnPropertyDescriptor(withoutCause, 'cause'),
        ).toBeUndefined();
        const rootCause = new SyntaxError('bad json');
        const withCause = new SseDeserializationError(
            'msg',
            'id',
            'ev',
            rootCause,
        );
        expect(
            Object.getOwnPropertyDescriptor(withCause, 'cause')?.value,
        ).toBe(rootCause);
    });

    it('isolates synchronous exceptions thrown by onEventFailure and commits the skipped id', async () => {
        const seenEvents: string[] = [];
        const raw = await SSEApiResponse.open(
            async () => ({
                response: chunkedResponse([
                    'id: poison\ndata: not-json\n\nid: good\ndata: {"ok":true}\n\n',
                ]),
                url: 'https://stream.example.test/events',
            }),
            (data) => JSON.parse(data) as { ok: boolean },
            {
                reconnect: false,
                onEventFailure: (error) => {
                    seenEvents.push(error.eventId ?? 'none');
                    throw new Error('observability hook failed');
                },
            },
        );
        const stream = await raw.value();
        const iterator = stream.messages()[Symbol.asyncIterator]();

        await expect(iterator.next()).resolves.toMatchObject({
            value: { data: { ok: true }, id: 'good' },
            done: false,
        });
        expect(seenEvents).toEqual(['poison']);
        expect(stream.lastEventId).toBe('good');
        await expect(iterator.next()).resolves.toEqual({
            value: undefined,
            done: true,
        });
        await expect(stream.closed).resolves.toEqual({ reason: 'eof' });
    });

    it('swallows rejected promises returned by async onEventFailure hooks without awaiting them', async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => {
            unhandled.push(reason);
        };
        process.on('unhandledRejection', onUnhandled);
        try {
            let releaseAsyncWrite!: () => void;
            const asyncGate = new Promise<void>((resolve) => {
                releaseAsyncWrite = resolve;
            });
            const raw = await SSEApiResponse.open(
                async () => ({
                    response: chunkedResponse([
                        'id: poison\ndata: not-json\n\nid: good\ndata: {"ok":true}\n\n',
                    ]),
                    url: 'https://stream.example.test/events',
                }),
                (data) => JSON.parse(data) as { ok: boolean },
                {
                    reconnect: false,
                    onEventFailure: async () => {
                        await asyncGate;
                        throw new Error('async persistence failed');
                    },
                },
            );
            const stream = await raw.value();

            await expect(collect(stream)).resolves.toEqual([{ ok: true }]);
            expect(stream.lastEventId).toBe('good');
            releaseAsyncWrite();
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(unhandled).toEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });

    it('stops immediately without advancing lastEventId when onEventFailure closes the subscription', async () => {
        let stream!: SseSubscription<{ n: number }>;
        const onEventFailure = vi.fn(() => {
            stream.close();
        });
        const raw = await SSEApiResponse.open(
            async () => ({
                response: chunkedResponse([
                    'id: evt-1\ndata: {"n":1}\n\n' +
                        'id: poison\ndata: not-json\n\n' +
                        'id: evt-2\ndata: {"n":2}\n\n',
                ]),
                url: 'https://stream.example.test/events',
            }),
            (data) => JSON.parse(data) as { n: number },
            { reconnect: false, onEventFailure },
        );
        stream = await raw.value();

        await expect(collect(stream)).resolves.toEqual([{ n: 1 }]);
        await expect(stream.closed).resolves.toEqual({ reason: 'aborted' });
        expect(onEventFailure).toHaveBeenCalledOnce();
        expect(stream.lastEventId).toBe('evt-1');
    });

    it('turns JSON/model conversion failures into terminal typed errors when deserializationFailure is terminate', async () => {
        const onEventFailure = vi.fn();
        const connector = vi.fn(async () => ({
            response: chunkedResponse(['id: poison\ndata: not-json\n\n']),
            url: 'https://stream.example.test/events',
        }));
        const raw = await SSEApiResponse.open(
            connector,
            (data) => JSON.parse(data),
            {
                deserializationFailure: 'terminate',
                onEventFailure,
                reconnect: { initialDelayMs: 0, maxAttempts: 1 },
            },
            { reconnect: true },
        );
        const stream = await raw.value();

        await expect(collect(stream)).rejects.toBeInstanceOf(
            SseDeserializationError,
        );
        await expect(stream.closed).resolves.toMatchObject({
            reason: 'error',
            error: expect.any(SseDeserializationError),
        });
        expect(onEventFailure).not.toHaveBeenCalled();
        expect(connector).toHaveBeenCalledOnce();
        expect(stream.lastEventId).toBeUndefined();
    });

    it('rejects invalid runtime deserializationFailure values before invoking the connector', async () => {
        const connector = vi.fn(async () => ({
            response: chunkedResponse([]),
            url: 'https://stream.example.test/events',
        }));

        await expect(
            SSEApiResponse.open(
                connector,
                (data) => data,
                {
                    deserializationFailure:
                        'invalid' as trading.SseDeserializationFailurePolicy,
                },
            ),
        ).rejects.toThrow(RangeError);
        expect(connector).not.toHaveBeenCalled();
    });

    it('reports undefined eventId on ID-less malformed blocks without losing sticky lastEventId', async () => {
        const failures: SseDeserializationError[] = [];
        const raw = await SSEApiResponse.open(
            async () => ({
                response: chunkedResponse([
                    'id: evt-1\ndata: {"n":1}\n\n' +
                        'data: not-json\n\n' +
                        'id:\ndata: also-bad\n\n' +
                        'id: evt-2\ndata: {"n":2}\n\n',
                ]),
                url: 'https://stream.example.test/events',
            }),
            (data) => JSON.parse(data) as { n: number },
            {
                reconnect: false,
                onEventFailure: (error) => failures.push(error),
            },
        );
        const stream = await raw.value();

        await expect(collect(stream)).resolves.toEqual([{ n: 1 }, { n: 2 }]);
        expect(failures.map((error) => error.eventId)).toEqual([undefined, '']);
        expect(stream.lastEventId).toBe('evt-2');
    });

    it('preserves sticky lastEventId when an ID-less corrupt block follows a valid event', async () => {
        const failures: SseDeserializationError[] = [];
        const raw = await SSEApiResponse.open(
            async () => ({
                response: chunkedResponse([
                    'id: evt-1\ndata: {"n":1}\n\ndata: not-json\n\n',
                ]),
                url: 'https://stream.example.test/events',
            }),
            (data) => JSON.parse(data) as { n: number },
            {
                reconnect: false,
                onEventFailure: (error) => failures.push(error),
            },
        );
        const stream = await raw.value();

        await expect(collect(stream)).resolves.toEqual([{ n: 1 }]);
        expect(failures).toHaveLength(1);
        expect(failures[0]?.eventId).toBeUndefined();
        expect(stream.lastEventId).toBe('evt-1');
    });

    it('enforces maxConsecutiveEventFailures across events and reconnects without advancing past the Nth failure', async () => {
        const failures: SseDeserializationError[] = [];
        const raw = await SSEApiResponse.open(
            async () => ({
                response: chunkedResponse([
                    'id: bad-1\ndata: not-json\n\n' +
                        'id: ok-1\ndata: {"n":1}\n\n' +
                        'id: bad-2\ndata: not-json\n\n' +
                        'id: bad-3\ndata: not-json\n\n' +
                        'id: ok-2\ndata: {"n":2}\n\n',
                ]),
                url: 'https://stream.example.test/events',
            }),
            (data) => JSON.parse(data) as { n: number },
            {
                reconnect: false,
                maxConsecutiveEventFailures: 2,
                onEventFailure: (error) => failures.push(error),
            },
        );
        const stream = await raw.value();

        await expect(collect(stream)).rejects.toBeInstanceOf(
            SseDeserializationError,
        );
        await expect(stream.closed).resolves.toMatchObject({
            reason: 'error',
            error: expect.any(SseDeserializationError),
        });
        expect(failures.map((error) => error.eventId)).toEqual([
            'bad-1',
            'bad-2',
            'bad-3',
        ]);
        expect(stream.lastEventId).toBe('bad-2');

        // Counter persists across reconnects.
        const reconnectFailures: SseDeserializationError[] = [];
        let call = 0;
        const reconnectRaw = await SSEApiResponse.open(
            async () => {
                call += 1;
                return {
                    response: chunkedResponse([
                        call === 1
                            ? 'id: r-bad-1\ndata: bad\n\n'
                            : 'id: r-bad-2\ndata: bad\n\n',
                    ]),
                    url: 'https://stream.example.test/events',
                };
            },
            (data) => JSON.parse(data),
            {
                reconnect: { initialDelayMs: 0, maxDelayMs: 0, maxAttempts: 3 },
                maxConsecutiveEventFailures: 2,
                onEventFailure: (error) => reconnectFailures.push(error),
            },
            { reconnect: true },
        );
        const reconnectStream = await reconnectRaw.value();
        await expect(collect(reconnectStream)).rejects.toBeInstanceOf(
            SseDeserializationError,
        );
        expect(call).toBe(2);
        expect(reconnectFailures.map((error) => error.eventId)).toEqual([
            'r-bad-1',
            'r-bad-2',
        ]);
        expect(reconnectStream.lastEventId).toBe('r-bad-1');
    });

    it('honors synchronous close inside the Nth onEventFailure before tripping maxConsecutiveEventFailures', async () => {
        let stream!: SseSubscription<{ n: number }>;
        const failures: SseDeserializationError[] = [];
        const raw = await SSEApiResponse.open(
            async () => ({
                response: chunkedResponse([
                    'id: bad-1\ndata: bad\n\nid: bad-2\ndata: bad\n\n',
                ]),
                url: 'https://stream.example.test/events',
            }),
            (data) => JSON.parse(data) as { n: number },
            {
                reconnect: false,
                maxConsecutiveEventFailures: 2,
                onEventFailure: (error) => {
                    failures.push(error);
                    if (failures.length === 2) stream.close();
                },
            },
        );
        stream = await raw.value();

        await expect(collect(stream)).resolves.toEqual([]);
        await expect(stream.closed).resolves.toEqual({ reason: 'aborted' });
        expect(failures.map((error) => error.eventId)).toEqual([
            'bad-1',
            'bad-2',
        ]);
        expect(stream.lastEventId).toBe('bad-1');
    });

    it.each([0, -1, Number.NaN, 1.5])(
        'rejects invalid maxConsecutiveEventFailures value %s before invoking the connector',
        async (invalidLimit) => {
            const connector = vi.fn(async () => ({
                response: chunkedResponse([]),
                url: 'https://stream.example.test/events',
            }));

            await expect(
                SSEApiResponse.open(connector, (data) => data, {
                    maxConsecutiveEventFailures: invalidLimit,
                }),
            ).rejects.toThrow(RangeError);
            expect(connector).not.toHaveBeenCalled();
        },
    );

    it('enforces event resource limits before transformation', async () => {
        const response = chunkedResponse(['data: 123456\n\n']);
        const raw = await SSEApiResponse.open(
            async () => ({ response, url: 'https://stream.example.test/events' }),
            (data) => data,
            { reconnect: false, maxEventBytes: 4 },
        );

        await expect(collect(await raw.value())).rejects.toBeInstanceOf(
            SseProtocolError,
        );
    });

    it('does not count a fragmented CRLF delimiter against the line limit', async () => {
        const accepted = await SSEApiResponse.open(
            async () => ({
                response: chunkedResponse(['data: x\r', '\n\r\n']),
                url: 'https://stream.example.test/events',
            }),
            (data) => data,
            { reconnect: false, maxLineBytes: 7 },
        );
        await expect(collect(await accepted.value())).resolves.toEqual(['x']);

        const rejected = await SSEApiResponse.open(
            async () => ({
                response: chunkedResponse(['data: x\r', '\n\r\n']),
                url: 'https://stream.example.test/events',
            }),
            (data) => data,
            { reconnect: false, maxLineBytes: 6 },
        );
        await expect(collect(await rejected.value())).rejects.toBeInstanceOf(
            SseProtocolError,
        );
    });

    it('reconnects with the latest event id and stops when iteration returns', async () => {
        const seenIds: Array<string | undefined> = [];
        const reconnects = vi.fn();
        let call = 0;
        const raw = await SSEApiResponse.open(
            async (lastEventId) => {
                seenIds.push(lastEventId);
                call += 1;
                return {
                    response: chunkedResponse([
                        call === 1
                            ? 'id: evt-1\ndata: {"n":1}\n\n'
                            : 'id: evt-2\ndata: {"n":2}\n\n',
                    ]),
                    url: 'https://stream.example.test/events',
                };
            },
            (data) => JSON.parse(data) as { n: number },
            {
                reconnect: { initialDelayMs: 0, maxDelayMs: 0 },
                onReconnect: reconnects,
            },
            { reconnect: true },
        );
        const stream = await raw.value();
        const iterator = stream[Symbol.asyncIterator]();

        await expect(iterator.next()).resolves.toEqual({ value: { n: 1 }, done: false });
        await expect(iterator.next()).resolves.toEqual({ value: { n: 2 }, done: false });
        await iterator.return?.();

        expect(seenIds).toEqual([undefined, 'evt-1']);
        expect(reconnects).toHaveBeenCalledTimes(1);
    });

    it('does not resume past an event interrupted before dispatch', async () => {
        const seenIds: Array<string | undefined> = [];
        let call = 0;
        const raw = await SSEApiResponse.open(
            async (lastEventId) => {
                seenIds.push(lastEventId);
                call += 1;
                return {
                    response: chunkedResponse([
                        call === 1
                            ? 'id: evt-1\ndata: {"n":1}\n\nid: evt-2\ndata: {"n":2}'
                            : 'id: evt-2\ndata: {"n":2}\n\n',
                    ]),
                    url: 'https://stream.example.test/events',
                };
            },
            (data) => JSON.parse(data) as { n: number },
            { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
            { reconnect: true },
        );
        const iterator = (await raw.value())[Symbol.asyncIterator]();

        await expect(iterator.next()).resolves.toEqual({
            value: { n: 1 },
            done: false,
        });
        await expect(iterator.next()).resolves.toEqual({
            value: { n: 2 },
            done: false,
        });
        await iterator.return?.();

        expect(seenIds).toEqual([undefined, 'evt-1']);
    });

    it('exposes only the event id delivered from a parsed batch', async () => {
        const raw = await SSEApiResponse.open(
            async () => ({
                response: chunkedResponse([
                    'id: evt-1\ndata: {"n":1}\n\nid: evt-2\ndata: {"n":2}\n\n',
                ]),
                url: 'https://stream.example.test/events',
            }),
            (data) => JSON.parse(data) as { n: number },
            { reconnect: false },
        );
        const stream = await raw.value();
        const iterator = stream.messages()[Symbol.asyncIterator]();

        await expect(iterator.next()).resolves.toMatchObject({
            value: { data: { n: 1 }, id: 'evt-1' },
            done: false,
        });
        expect(stream.lastEventId).toBe('evt-1');

        await iterator.return?.();
    });

    it('does not checkpoint an event that fails deserialization when deserializationFailure is terminate', async () => {
        const onEventFailure = vi.fn();
        const raw = await SSEApiResponse.open(
            async () => ({
                response: chunkedResponse([
                    'id: evt-1\ndata: {"n":1}\n\nid: evt-2\ndata: not-json\n\n',
                ]),
                url: 'https://stream.example.test/events',
            }),
            (data) => JSON.parse(data) as { n: number },
            {
                reconnect: false,
                deserializationFailure: 'terminate',
                onEventFailure,
            },
        );
        const stream = await raw.value();
        const iterator = stream.messages()[Symbol.asyncIterator]();

        await expect(iterator.next()).resolves.toMatchObject({
            value: { data: { n: 1 }, id: 'evt-1' },
            done: false,
        });
        await expect(iterator.next()).rejects.toBeInstanceOf(
            SseDeserializationError,
        );
        expect(stream.lastEventId).toBe('evt-1');
        expect(onEventFailure).not.toHaveBeenCalled();
    });

    it('reconnects with the skipped event id after a drop and bounds repeated poison-only reconnects', async () => {
        const seenIds: Array<string | undefined> = [];
        const failedIds: Array<string | undefined> = [];
        let call = 0;
        const raw = await SSEApiResponse.open(
            async (lastEventId) => {
                seenIds.push(lastEventId);
                call += 1;
                return {
                    response: chunkedResponse([
                        call === 1
                            ? 'id: poison-1\ndata: not-json\n\n'
                            : 'id: evt-2\ndata: {"n":2}\n\n',
                    ]),
                    url: 'https://stream.example.test/events',
                };
            },
            (data) => JSON.parse(data) as { n: number },
            {
                reconnect: { initialDelayMs: 0, maxDelayMs: 0, maxAttempts: 2 },
                onEventFailure: (error) => failedIds.push(error.eventId),
            },
            { reconnect: true },
        );
        const stream = await raw.value();
        const iterator = stream[Symbol.asyncIterator]();

        await expect(iterator.next()).resolves.toEqual({
            value: { n: 2 },
            done: false,
        });
        await iterator.return?.();

        expect(seenIds).toEqual([undefined, 'poison-1']);
        expect(failedIds).toEqual(['poison-1']);
    });

    it('enforces maxAttempts and maxElapsedMs when reconnected streams only replay undecodable events', async () => {
        const onEventFailure = vi.fn();
        const connector = vi.fn(async () => ({
            response: chunkedResponse(['id: poison\ndata: not-json\n\n']),
            url: 'https://stream.example.test/events',
        }));

        const boundedByAttempts = await SSEApiResponse.open(
            connector,
            (data) => JSON.parse(data),
            {
                reconnect: { initialDelayMs: 0, maxDelayMs: 0, maxAttempts: 2 },
                onEventFailure,
            },
            { reconnect: true },
        );

        const boundedByAttemptsStream = await boundedByAttempts.value();
        await expect(collect(boundedByAttemptsStream)).rejects.toBeInstanceOf(
            SseProtocolError,
        );
        await expect(boundedByAttemptsStream.closed).resolves.toMatchObject({
            reason: 'error',
            error: expect.any(SseProtocolError),
        });
        expect(connector).toHaveBeenCalledTimes(3);
        expect(onEventFailure).toHaveBeenCalledTimes(3);

        vi.useFakeTimers();
        try {
            const elapsedFailures: SseDeserializationError[] = [];
            const elapsedConnector = vi.fn(async () => ({
                response: chunkedResponse([
                    'retry: 20\nid: poison\ndata: not-json\n\n',
                ]),
                url: 'https://stream.example.test/events',
            }));
            const boundedByElapsed = await SSEApiResponse.open(
                elapsedConnector,
                (data) => JSON.parse(data),
                {
                    reconnect: { maxElapsedMs: 35 },
                    onEventFailure: (error) => elapsedFailures.push(error),
                },
                { reconnect: true },
            );

            const elapsedStream = await boundedByElapsed.value();
            const collected = collect(elapsedStream);
            const rejected = expect(collected).rejects.toBeInstanceOf(
                SseProtocolError,
            );
            await vi.advanceTimersByTimeAsync(20);
            await rejected;
            await expect(elapsedStream.closed).resolves.toMatchObject({
                reason: 'error',
                error: expect.any(SseProtocolError),
            });
            expect(elapsedConnector).toHaveBeenCalledTimes(2);
            expect(elapsedFailures).toHaveLength(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('commits a data-less event id only after earlier batched messages drain', async () => {
        const raw = await SSEApiResponse.open(
            async () => ({
                response: chunkedResponse([
                    'id: evt-1\ndata: first\n\nid: checkpoint\n\n',
                ]),
                url: 'https://stream.example.test/events',
            }),
            (data) => data,
            { reconnect: false },
        );
        const stream = await raw.value();
        const iterator = stream.messages()[Symbol.asyncIterator]();

        await expect(iterator.next()).resolves.toMatchObject({
            value: { data: 'first', id: 'evt-1' },
            done: false,
        });
        expect(stream.lastEventId).toBe('evt-1');
        await expect(iterator.next()).resolves.toEqual({
            value: undefined,
            done: true,
        });
        expect(stream.lastEventId).toBe('checkpoint');
    });

    it('reconnects from the final delivered id after draining a parsed batch', async () => {
        const seenIds: Array<string | undefined> = [];
        let call = 0;
        const raw = await SSEApiResponse.open(
            async (lastEventId) => {
                seenIds.push(lastEventId);
                call += 1;
                return {
                    response: chunkedResponse([
                        call === 1
                            ? 'id: evt-1\ndata: {"n":1}\n\nid: evt-2\ndata: {"n":2}\n\n'
                            : 'id: evt-3\ndata: {"n":3}\n\n',
                    ]),
                    url: 'https://stream.example.test/events',
                };
            },
            (data) => JSON.parse(data) as { n: number },
            { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
            { reconnect: true },
        );
        const stream = await raw.value();
        const iterator = stream[Symbol.asyncIterator]();

        await expect(iterator.next()).resolves.toEqual({
            value: { n: 1 },
            done: false,
        });
        await expect(iterator.next()).resolves.toEqual({
            value: { n: 2 },
            done: false,
        });
        await expect(iterator.next()).resolves.toEqual({
            value: { n: 3 },
            done: false,
        });
        await iterator.return?.();

        expect(seenIds).toEqual([undefined, 'evt-2']);
    });

    it('retries the initial connection and honors Retry-After', async () => {
        vi.useFakeTimers();
        try {
            const reconnect = vi.fn();
            const connector = vi.fn(async () => {
                if (connector.mock.calls.length === 1) {
                    throw new trading.ApiError(
                        new Response(null, { status: 503 }),
                        503,
                        undefined,
                        'unavailable',
                        undefined,
                        40,
                    );
                }
                return {
                    response: chunkedResponse(['data: ready\n\n']),
                    url: 'https://stream.example.test/events',
                };
            });
            const opening = SSEApiResponse.open(
                connector,
                (data) => data,
                {
                    reconnect: { initialDelayMs: 0, maxDelayMs: 100, maxAttempts: 1 },
                    onReconnect: reconnect,
                },
                { reconnect: true, bounded: true },
            );

            await vi.advanceTimersByTimeAsync(39);
            expect(connector).toHaveBeenCalledOnce();
            await vi.advanceTimersByTimeAsync(1);
            const stream = await (await opening).value();

            await expect(collect(stream)).resolves.toEqual(['ready']);
            expect(reconnect).toHaveBeenCalledWith(
                expect.objectContaining({ attempt: 1, delayMs: 40 }),
            );
        } finally {
            vi.useRealTimers();
        }
    });

    it('retries an initial connect timeout', async () => {
        const connector = vi.fn(async () => {
            if (connector.mock.calls.length === 1) {
                throw new trading.FetchError(
                    new DOMException('connect timed out', 'TimeoutError'),
                );
            }
            return {
                response: chunkedResponse(['data: recovered\n\n']),
                url: 'https://stream.example.test/events',
            };
        });
        const raw = await SSEApiResponse.open(
            connector,
            (data) => data,
            {
                reconnect: { initialDelayMs: 0, maxDelayMs: 0, maxAttempts: 1 },
            },
            { reconnect: true, bounded: true },
        );

        await expect(collect(await raw.value())).resolves.toEqual(['recovered']);
        expect(connector).toHaveBeenCalledTimes(2);
    });

    it('bounds initial retries by default', async () => {
        const connector = vi.fn(async () => {
            throw new trading.ApiError(
                new Response(null, { status: 503 }),
                503,
                undefined,
                'unavailable',
            );
        });

        await expect(
            SSEApiResponse.open(
                connector,
                (data) => data,
                { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
                { reconnect: true },
            ),
        ).rejects.toMatchObject({ status: 503 });
        expect(connector).toHaveBeenCalledTimes(3);
    });

    it('treats bounded EOF and HTTP 204 as terminal', async () => {
        for (const response of [
            chunkedResponse(['data: one\n\n']),
            new Response(null, { status: 204 }),
        ]) {
            const connector = vi.fn(async () => ({
                response,
                url: 'https://stream.example.test/events',
            }));
            const raw = await SSEApiResponse.open(
                connector,
                (data) => data,
                { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
                { reconnect: true, bounded: response.status !== 204 },
            );

            await collect(await raw.value());
            expect(connector).toHaveBeenCalledOnce();
        }
    });

    it('honors reconnect attempt limits across connections without events', async () => {
        const connector = vi.fn(async () => ({
            response: chunkedResponse([]),
            url: 'https://stream.example.test/events',
        }));
        const raw = await SSEApiResponse.open(
            connector,
            (data) => data,
            {
                reconnect: {
                    initialDelayMs: 0,
                    maxDelayMs: 0,
                    maxAttempts: 1,
                },
            },
            { reconnect: true },
        );

        const attemptsStream = await raw.value();
        await expect(collect(attemptsStream)).rejects.toBeInstanceOf(
            SseProtocolError,
        );
        await expect(attemptsStream.closed).resolves.toMatchObject({
            reason: 'error',
            error: expect.any(SseProtocolError),
        });
        expect(connector).toHaveBeenCalledTimes(2);
    });

    it('does not schedule a reconnect beyond the elapsed-time budget', async () => {
        const connector = vi.fn(async () => ({
            response: chunkedResponse([]),
            url: 'https://stream.example.test/events',
        }));
        const raw = await SSEApiResponse.open(
            connector,
            (data) => data,
            {
                reconnect: {
                    initialDelayMs: 100,
                    maxElapsedMs: 50,
                },
            },
            { reconnect: true },
        );

        const elapsedStream = await raw.value();
        await expect(collect(elapsedStream)).rejects.toBeInstanceOf(
            SseProtocolError,
        );
        await expect(elapsedStream.closed).resolves.toMatchObject({
            reason: 'error',
            error: expect.any(SseProtocolError),
        });
        expect(connector).toHaveBeenCalledOnce();
    });

    it('does not deduplicate inclusive replay after reconnect', async () => {
        const connector = vi.fn(async () => ({
            response: chunkedResponse(['id: same\ndata: repeated\n\n']),
            url: 'https://stream.example.test/events',
        }));
        const raw = await SSEApiResponse.open(
            connector,
            (data) => data,
            { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
            { reconnect: true },
        );
        const iterator = (await raw.value())[Symbol.asyncIterator]();

        await expect(iterator.next()).resolves.toMatchObject({ value: 'repeated' });
        await expect(iterator.next()).resolves.toMatchObject({ value: 'repeated' });
        await iterator.return?.();

        expect(connector.mock.calls[1]?.[0]).toBe('same');
    });

    it('cancels the reader exactly once when a consumer breaks iteration', async () => {
        const cancel = vi.fn();
        const encoder = new TextEncoder();
        const response = new Response(
            new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(encoder.encode('data: first\n\n'));
                },
                cancel,
            }),
            { headers: { 'Content-Type': 'text/event-stream' } },
        );
        const raw = await SSEApiResponse.open(
            async () => ({ response, url: 'https://stream.example.test/events' }),
            (data) => data,
            { reconnect: false },
        );
        const stream = await raw.value();

        for await (const value of stream) {
            expect(value).toBe('first');
            break;
        }

        await expect(stream.closed).resolves.toEqual({ reason: 'eof' });
        expect(cancel).toHaveBeenCalledOnce();
    });

    it.each([
        ['data iterator', (stream: SseSubscription<string>) => stream[Symbol.asyncIterator]()],
        ['message iterator', (stream: SseSubscription<string>) => stream.messages()[Symbol.asyncIterator]()],
    ])('closes an opened subscription when the %s returns before next', async (_label, iteratorFor) => {
        const cancel = vi.fn();
        const raw = await SSEApiResponse.open(
            async () => ({
                response: new Response(
                    new ReadableStream<Uint8Array>({ cancel }),
                    { headers: { 'Content-Type': 'text/event-stream' } },
                ),
                url: 'https://stream.example.test/events',
            }),
            (data) => data,
            { reconnect: false },
        );
        const stream = await raw.value();
        const iterator = iteratorFor(stream);

        await expect(iterator.return?.()).resolves.toEqual({
            value: undefined,
            done: true,
        });
        await expect(stream.closed).resolves.toEqual({ reason: 'aborted' });
        expect(cancel).toHaveBeenCalledOnce();
    });

    it.each([
        ['data iterator', (stream: SseSubscription<string>) => stream[Symbol.asyncIterator]()],
        ['message iterator', (stream: SseSubscription<string>) => stream.messages()[Symbol.asyncIterator]()],
    ])('actively cancels a pending read when the %s returns', async (_label, iteratorFor) => {
        const cancel = vi.fn();
        const raw = await SSEApiResponse.open(
            async () => ({
                response: new Response(
                    new ReadableStream<Uint8Array>({
                        pull: () => new Promise<void>(() => {}),
                        cancel,
                    }),
                    { headers: { 'Content-Type': 'text/event-stream' } },
                ),
                url: 'https://stream.example.test/events',
            }),
            (data) => data,
            { reconnect: false },
        );
        const stream = await raw.value();
        const iterator = iteratorFor(stream);
        const next = iterator.next();
        await Promise.resolve();

        await expect(iterator.return?.()).resolves.toEqual({
            value: undefined,
            done: true,
        });
        await expect(next).resolves.toEqual({ value: undefined, done: true });
        await expect(stream.closed).resolves.toEqual({ reason: 'aborted' });
        expect(cancel).toHaveBeenCalledOnce();
    });

    it('actively cancels a pending read when an iterator throws', async () => {
        const cancel = vi.fn();
        const raw = await SSEApiResponse.open(
            async () => ({
                response: new Response(
                    new ReadableStream<Uint8Array>({
                        pull: () => new Promise<void>(() => {}),
                        cancel,
                    }),
                    { headers: { 'Content-Type': 'text/event-stream' } },
                ),
                url: 'https://stream.example.test/events',
            }),
            (data) => data,
            { reconnect: false },
        );
        const stream = await raw.value();
        const iterator = stream[Symbol.asyncIterator]();
        const next = iterator.next();
        await Promise.resolve();
        const consumerError = new Error('consumer stopped');

        await expect(iterator.throw?.(consumerError)).rejects.toBe(consumerError);
        await expect(next).resolves.toEqual({ value: undefined, done: true });
        await expect(stream.closed).resolves.toEqual({ reason: 'aborted' });
        expect(cancel).toHaveBeenCalledOnce();
    });

    it.each([
        ['top-level signal', (signal: AbortSignal) => ({ signal, reconnect: false })],
        ['requestInit.signal', (signal: AbortSignal) => ({
            requestInit: { signal },
            reconnect: false,
        })],
    ])('actively cancels a pending read through %s', async (_label, options) => {
        const cancel = vi.fn();
        const controller = new AbortController();
        const raw = await SSEApiResponse.open(
            async () => ({
                response: new Response(
                    new ReadableStream<Uint8Array>({
                        pull: () => new Promise<void>(() => {}),
                        cancel,
                    }),
                    { headers: { 'Content-Type': 'text/event-stream' } },
                ),
                url: 'https://stream.example.test/events',
            }),
            (data) => data,
            options(controller.signal),
        );
        const stream = await raw.value();
        const next = stream[Symbol.asyncIterator]().next();
        await Promise.resolve();

        controller.abort(new DOMException('cancelled', 'AbortError'));

        await expect(next).resolves.toEqual({ value: undefined, done: true });
        await expect(stream.closed).resolves.toEqual({ reason: 'aborted' });
        expect(cancel).toHaveBeenCalledOnce();
    });

    it('does not deliver buffered events after close', async () => {
        const response = chunkedResponse([
            'data: first\n\ndata: second\n\n',
        ]);
        const raw = await SSEApiResponse.open(
            async () => ({
                response,
                url: 'https://stream.example.test/events',
            }),
            (data) => data,
            { reconnect: false },
        );
        const stream = await raw.value();
        const iterator = stream[Symbol.asyncIterator]();

        await expect(iterator.next()).resolves.toEqual({
            value: 'first',
            done: false,
        });
        stream.close();

        await expect(iterator.next()).resolves.toEqual({
            value: undefined,
            done: true,
        });
        await expect(stream.closed).resolves.toEqual({ reason: 'aborted' });
    });

    it('finalizes an externally aborted subscription while consumption is paused', async () => {
        const cancel = vi.fn();
        const controller = new AbortController();
        const encoder = new TextEncoder();
        const raw = await SSEApiResponse.open(
            async () => ({
                response: new Response(
                    new ReadableStream<Uint8Array>({
                        start(streamController) {
                            streamController.enqueue(
                                encoder.encode('data: first\n\n'),
                            );
                        },
                        cancel,
                    }),
                    { headers: { 'Content-Type': 'text/event-stream' } },
                ),
                url: 'https://stream.example.test/events',
            }),
            (data) => data,
            { signal: controller.signal, reconnect: false },
        );
        const stream = await raw.value();
        const iterator = stream[Symbol.asyncIterator]();

        await expect(iterator.next()).resolves.toEqual({
            value: 'first',
            done: false,
        });
        controller.abort(new DOMException('cancelled', 'AbortError'));

        await expect(stream.closed).resolves.toEqual({ reason: 'aborted' });
        await expect(iterator.next()).resolves.toEqual({
            value: undefined,
            done: true,
        });
        expect(cancel).toHaveBeenCalledOnce();
    });

    it('finalizes an opened subscription aborted before consumption', async () => {
        const cancel = vi.fn();
        const controller = new AbortController();
        const raw = await SSEApiResponse.open(
            async () => ({
                response: new Response(
                    new ReadableStream<Uint8Array>({ cancel }),
                    { headers: { 'Content-Type': 'text/event-stream' } },
                ),
                url: 'https://stream.example.test/events',
            }),
            (data) => data,
            { signal: controller.signal, reconnect: false },
        );
        const stream = await raw.value();

        controller.abort(new DOMException('cancelled', 'AbortError'));

        await expect(stream.closed).resolves.toEqual({ reason: 'aborted' });
        expect(cancel).toHaveBeenCalledOnce();
    });

    it('actively cancels a pending read at maxDurationMs', async () => {
        vi.useFakeTimers();
        try {
            const cancel = vi.fn();
            const raw = await SSEApiResponse.open(
                async () => ({
                    response: new Response(
                        new ReadableStream<Uint8Array>({
                            pull: () => new Promise<void>(() => {}),
                            cancel,
                        }),
                        { headers: { 'Content-Type': 'text/event-stream' } },
                    ),
                    url: 'https://stream.example.test/events',
                }),
                (data) => data,
                { maxDurationMs: 10, reconnect: false },
            );
            const stream = await raw.value();
            const next = stream[Symbol.asyncIterator]().next();

            await vi.advanceTimersByTimeAsync(10);

            await expect(next).resolves.toEqual({ value: undefined, done: true });
            await expect(stream.closed).resolves.toEqual({ reason: 'aborted' });
            expect(cancel).toHaveBeenCalledOnce();
        } finally {
            vi.useRealTimers();
        }
    });

    it.each([
        ['top-level signal', (signal: AbortSignal) => ({ signal })],
        ['requestInit.signal', (signal: AbortSignal) => ({
            requestInit: { signal },
        })],
    ])('cancels an initial reconnect sleep promptly through %s', async (_label, signalOptions) => {
        vi.useFakeTimers();
        try {
            const controller = new AbortController();
            const connector = vi.fn(async () => {
                throw new trading.ApiError(
                    new Response(null, { status: 503 }),
                    503,
                    undefined,
                    'unavailable',
                );
            });
            const opening = SSEApiResponse.open(
                connector,
                (data) => data,
                {
                    ...signalOptions(controller.signal),
                    reconnect: { initialDelayMs: 10_000, maxDelayMs: 10_000 },
                },
                { reconnect: true },
            );
            await Promise.resolve();

            controller.abort(new DOMException('cancelled', 'AbortError'));

            await expect(opening).rejects.toMatchObject({ name: 'AbortError' });
            expect(connector).toHaveBeenCalledOnce();
        } finally {
            vi.useRealTimers();
        }
    });

    it('rejects an already-aborted subscription before invoking the connector', async () => {
        const controller = new AbortController();
        controller.abort(new DOMException('cancelled', 'AbortError'));
        const connector = vi.fn(async () => ({
            response: chunkedResponse([]),
            url: 'https://stream.example.test/events',
        }));

        await expect(
            SSEApiResponse.open(connector, (data) => data, {
                signal: controller.signal,
            }),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(connector).not.toHaveBeenCalled();
    });

    it('rejects and disposes a connector response that resolves after cancellation', async () => {
        const controller = new AbortController();
        const cancel = vi.fn();
        let resolveConnection!: (connection: {
            response: Response;
            url: string;
        }) => void;
        const connector = vi.fn(
            () =>
                new Promise<{ response: Response; url: string }>((resolve) => {
                    resolveConnection = resolve;
                }),
        );
        const opening = SSEApiResponse.open(
            connector,
            (data) => data,
            { signal: controller.signal, reconnect: false },
        );
        await Promise.resolve();

        controller.abort(new DOMException('cancelled', 'AbortError'));
        resolveConnection({
            response: new Response(
                new ReadableStream<Uint8Array>({ cancel }),
                { headers: { 'Content-Type': 'text/event-stream' } },
            ),
            url: 'https://stream.example.test/events',
        });

        await expect(opening).rejects.toMatchObject({ name: 'AbortError' });
        expect(cancel).toHaveBeenCalledOnce();
    });

    it.each(['top-level', 'nested'])(
        'composes top-level and nested signals when the %s signal aborts',
        async (source) => {
            const topLevel = new AbortController();
            const nested = new AbortController();
            const cancel = vi.fn();
            const raw = await SSEApiResponse.open(
                async () => ({
                    response: new Response(
                        new ReadableStream<Uint8Array>({
                            pull: () => new Promise<void>(() => {}),
                            cancel,
                        }),
                        {
                            headers: {
                                'Content-Type': 'text/event-stream',
                            },
                        },
                    ),
                    url: 'https://stream.example.test/events',
                }),
                (data) => data,
                {
                    signal: topLevel.signal,
                    requestInit: { signal: nested.signal },
                    reconnect: false,
                },
            );
            const next = raw.value().then((stream) =>
                stream[Symbol.asyncIterator]().next(),
            );
            await Promise.resolve();

            (source === 'top-level' ? topLevel : nested).abort(
                new DOMException('cancelled', 'AbortError'),
            );

            await expect(next).resolves.toEqual({
                value: undefined,
                done: true,
            });
            expect(cancel).toHaveBeenCalledOnce();
        },
    );

    it('enforces single-consumer semantics across data and message iterators', async () => {
        const raw = await SSEApiResponse.open(
            async () => ({
                response: chunkedResponse(['data: one\n\n']),
                url: 'https://stream.example.test/events',
            }),
            (data) => data,
            { reconnect: false },
        );
        const stream = await raw.value();

        await expect(collect(stream.messages())).resolves.toHaveLength(1);
        await expect(collect(stream)).rejects.toThrow(
            'An SSE subscription can only be consumed once',
        );
    });

    it('ignores NUL ids and incomplete events at EOF', async () => {
        const raw = await SSEApiResponse.open(
            async () => ({
                response: chunkedResponse([
                    'id: kept\ndata: first\n\nid: ignored\u0000value\ndata: second\n\nid: not-dispatched\ndata: incomplete',
                ]),
                url: 'https://stream.example.test/events',
            }),
            (data) => data,
            { reconnect: false },
        );
        const stream = await raw.value();

        await expect(collect(stream.messages())).resolves.toEqual([
            { data: 'first', id: 'kept', event: undefined, retry: undefined },
            { data: 'second', id: 'kept', event: undefined, retry: undefined },
        ]);
        expect(stream.lastEventId).toBe('kept');
    });

    it('honors the server retry field before reconnecting', async () => {
        vi.useFakeTimers();
        try {
            let attempt = 0;
            const reconnect = vi.fn();
            const connector = vi.fn(async () => {
                attempt += 1;
                return {
                    response: chunkedResponse([
                        attempt === 1
                            ? 'retry: 25\ndata: first\n\n'
                            : 'data: second\n\n',
                    ]),
                    url: 'https://stream.example.test/events',
                };
            });
            const raw = await SSEApiResponse.open(
                connector,
                (data) => data,
                {
                    reconnect: { initialDelayMs: 0, maxDelayMs: 100 },
                    onReconnect: reconnect,
                },
                { reconnect: true },
            );
            const iterator = (await raw.value())[Symbol.asyncIterator]();

            await expect(iterator.next()).resolves.toMatchObject({ value: 'first' });
            const next = iterator.next();
            await vi.advanceTimersByTimeAsync(24);
            expect(connector).toHaveBeenCalledOnce();
            await vi.advanceTimersByTimeAsync(1);
            await expect(next).resolves.toMatchObject({ value: 'second' });
            await iterator.return?.();

            expect(reconnect).toHaveBeenCalledWith(
                expect.objectContaining({ delayMs: 25 }),
            );
        } finally {
            vi.useRealTimers();
        }
    });

    it('persists the server retry interval across connections', async () => {
        vi.useFakeTimers();
        try {
            let attempt = 0;
            const reconnect = vi.fn();
            const connector = vi.fn(async () => {
                attempt += 1;
                return {
                    response: chunkedResponse([
                        attempt === 1
                            ? 'retry: 25\ndata: first\n\n'
                            : `data: event-${attempt}\n\n`,
                    ]),
                    url: 'https://stream.example.test/events',
                };
            });
            const raw = await SSEApiResponse.open(
                connector,
                (data) => data,
                {
                    reconnect: { initialDelayMs: 0, maxDelayMs: 100 },
                    onReconnect: reconnect,
                },
                { reconnect: true },
            );
            const iterator = (await raw.value()).messages()[Symbol.asyncIterator]();

            await expect(iterator.next()).resolves.toMatchObject({
                value: { data: 'first', retry: 25 },
            });
            const second = iterator.next();
            await vi.advanceTimersByTimeAsync(25);
            await expect(second).resolves.toMatchObject({
                value: { data: 'event-2', retry: 25 },
            });
            const third = iterator.next();
            await vi.advanceTimersByTimeAsync(25);
            await expect(third).resolves.toMatchObject({
                value: { data: 'event-3', retry: 25 },
            });
            await iterator.return?.();

            expect(reconnect).toHaveBeenNthCalledWith(
                2,
                expect.objectContaining({ delayMs: 25 }),
            );
        } finally {
            vi.useRealTimers();
        }
    });

    it('cancels and reconnects a connection after the configured idle timeout', async () => {
        vi.useFakeTimers();
        try {
            const cancel = vi.fn();
            let attempt = 0;
            const connector = vi.fn(async () => {
                attempt += 1;
                return {
                    response:
                        attempt === 1
                            ? new Response(new ReadableStream({ cancel }), {
                                  headers: {
                                      'Content-Type': 'text/event-stream',
                                  },
                              })
                            : chunkedResponse(['data: recovered\n\n']),
                    url: 'https://stream.example.test/events',
                };
            });
            const raw = await SSEApiResponse.open(
                connector,
                (data) => data,
                {
                    idleTimeoutMs: 10,
                    reconnect: { initialDelayMs: 0, maxDelayMs: 0 },
                },
                { reconnect: true },
            );
            const iterator = (await raw.value())[Symbol.asyncIterator]();
            const next = iterator.next();

            await vi.advanceTimersByTimeAsync(10);
            await vi.runOnlyPendingTimersAsync();
            await expect(next).resolves.toMatchObject({ value: 'recovered' });
            await iterator.return?.();

            expect(cancel).toHaveBeenCalledOnce();
            expect(connector).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('generated SSE operation metadata', () => {
    it('merges legacy top-level RequestInit fields with generated SSE headers', async () => {
        let seenInit: RequestInit | undefined;
        const api = new trading.EventsApi(
            new trading.Configuration({
                keyId: 'AKTEST',
                secret: 'sekret',
                headers: { 'X-Configured': 'configured' },
                userAgent: 'alpaca-sse-test',
                fetchApi: async (_url, init) => {
                    seenInit = init;
                    return chunkedResponse([]);
                },
            }),
        );

        const stream = await api.subscribeToActivitiesSSE(
            {},
            {
                headers: {
                    Authorization: 'Bearer custom',
                    'X-Compatibility': 'preserved',
                },
                requestInit: {
                    headers: { 'X-Nested': 'nested' },
                },
                credentials: 'include',
                reconnect: false,
            },
        );

        expect(new Headers(seenInit?.headers).get('X-Compatibility')).toBe(
            'preserved',
        );
        expect(new Headers(seenInit?.headers).get('X-Nested')).toBe('nested');
        expect(new Headers(seenInit?.headers).get('Authorization')).toBe(
            'Bearer custom',
        );
        expect(new Headers(seenInit?.headers).get('Accept')).toBe(
            'text/event-stream',
        );
        expect(new Headers(seenInit?.headers).get('APCA-API-KEY-ID')).toBe(
            'AKTEST',
        );
        expect(
            new Headers(seenInit?.headers).get('APCA-API-SECRET-KEY'),
        ).toBe('sekret');
        expect(new Headers(seenInit?.headers).get('X-Configured')).toBe(
            'configured',
        );
        expect(new Headers(seenInit?.headers).get('User-Agent')).toBe(
            'alpaca-sse-test',
        );
        expect(seenInit?.credentials).toBe('include');
        stream.close();
    });

    it('deduplicates mixed-case configuration and generated SSE headers', async () => {
        let seenInit: RequestInit | undefined;
        const accessToken = vi.fn(async () => 'unused-token');
        const api = new trading.EventsApi(
            new trading.Configuration({
                keyId: 'generated-key',
                secret: 'generated-secret',
                accessToken,
                headers: {
                    accept: 'application/json',
                    'apca-api-key-id': 'configured-key',
                    'APCA-API-SECRET-KEY': 'configured-secret',
                    authorization: 'Bearer configured',
                },
                fetchApi: async (_url, init) => {
                    seenInit = init;
                    return chunkedResponse([]);
                },
            }),
        );

        const stream = await api.subscribeToActivitiesSSE(
            {},
            { reconnect: false },
        );

        const headers = new Headers(seenInit?.headers);
        expect(headers.get('Accept')).toBe('text/event-stream');
        expect(headers.get('APCA-API-KEY-ID')).toBe('generated-key');
        expect(headers.get('APCA-API-SECRET-KEY')).toBe('generated-secret');
        expect(headers.get('Authorization')).toBe('Bearer configured');
        expect(accessToken).not.toHaveBeenCalled();
        stream.close();
    });

    it('applies Basic auth to the generated corporate-actions SSE request', async () => {
        let seenInit: RequestInit | undefined;
        const api = new marketData.CorporateActionsApi(
            new marketData.Configuration({
                username: 'stream-user',
                password: 'stream-password',
                fetchApi: async (_url, init) => {
                    seenInit = init;
                    return chunkedResponse([]);
                },
            }),
        );

        const stream = await api.subscribeToCorporateActionsEventsSSE(
            {},
            { reconnect: false },
        );

        expect(new Headers(seenInit?.headers).get('Authorization')).toBe(
            `Basic ${btoa('stream-user:stream-password')}`,
        );
        stream.close();
    });

    const validActivityPayload = (eventId: string) =>
        JSON.stringify({
            activity_type: 'TRD',
            at: '2026-01-02T14:43:59Z',
            currency: 'USD',
            event_id: eventId,
            executed_at: '2026-01-02T14:43:59Z',
            ref_id: 'ref-1',
            settle_date: '2026-01-05',
            status: 'executed',
            details: {
                asset_id: 'asset-1',
                cum_qty: '1',
                execution_type: 'fill',
                leaves_qty: '0',
                order_id: 'order-1',
                order_status: 'filled',
                side: 'buy',
                symbol: 'AAPL',
            },
        });

    it.each([
        [
            'updates',
            `id: fresh-1\ndata: ${validActivityPayload('evt-fresh-1')}\n\n`,
            'fresh-1',
        ],
        [
            'resets',
            `id:\ndata: ${validActivityPayload('evt-reset-1')}\n\n`,
            null,
        ],
    ])(
        '%s a custom initial Last-Event-ID before reconnecting',
        async (_behavior, firstBody, expectedReconnectId) => {
            const seenIds: Array<string | null> = [];
            let attempt = 0;
            const api = new trading.EventsApi(
                new trading.Configuration({
                    fetchApi: async (_url, init) => {
                        seenIds.push(
                            new Headers(init?.headers).get('Last-Event-ID'),
                        );
                        attempt += 1;
                        return attempt === 1
                            ? chunkedResponse([firstBody])
                            : new Response(null, { status: 204 });
                    },
                }),
            );

            const stream = await api.subscribeToActivitiesSSE(
                {},
                {
                    headers: { 'Last-Event-ID': 'stale-initial-id' },
                    reconnect: { initialDelayMs: 0, maxDelayMs: 0 },
                },
            );

            expect(stream.lastEventId).toBe('stale-initial-id');
            await expect(collect(stream)).resolves.toHaveLength(1);
            expect(seenIds).toEqual([
                'stale-initial-id',
                expectedReconnectId,
            ]);
        },
    );

    it('refreshes function-backed API credentials before each reconnect', async () => {
        let credentialCall = 0;
        let attempt = 0;
        const seenCredentials: Array<[string | null, string | null]> = [];
        const api = new trading.EventsApi(
            new trading.Configuration({
                apiKey: async (name) => `${name}-${++credentialCall}`,
                fetchApi: async (_url, init) => {
                    const headers = new Headers(init?.headers);
                    seenCredentials.push([
                        headers.get('APCA-API-KEY-ID'),
                        headers.get('APCA-API-SECRET-KEY'),
                    ]);
                    attempt += 1;
                    return attempt === 1
                        ? chunkedResponse([
                              `data: ${validActivityPayload('evt-cred-1')}\n\n`,
                          ])
                        : new Response(null, { status: 204 });
                },
            }),
        );

        const stream = await api.subscribeToActivitiesSSE(
            {},
            { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
        );

        await expect(collect(stream)).resolves.toHaveLength(1);
        expect(credentialCall).toBe(4);
        expect(seenCredentials).toEqual([
            ['APCA-API-KEY-ID-1', 'APCA-API-SECRET-KEY-2'],
            ['APCA-API-KEY-ID-3', 'APCA-API-SECRET-KEY-4'],
        ]);
    });

    it('refreshes a facade OAuth provider before each SSE reconnect', async () => {
        let tokenCall = 0;
        let attempt = 0;
        const seenTokens: Array<string | null> = [];
        const alpaca = new Alpaca({
            accessToken: async () => `token-${++tokenCall}`,
            rateLimit: false,
            fetchApi: async (_url, init) => {
                seenTokens.push(
                    new Headers(init?.headers).get('Authorization'),
                );
                attempt += 1;
                return attempt === 1
                    ? chunkedResponse([])
                    : new Response(null, { status: 204 });
            },
        });

        const stream = await alpaca.trading.subscribeActivities(
            {},
            { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
        );

        await expect(collect(stream)).resolves.toEqual([]);
        expect(seenTokens).toEqual([
            'Bearer token-1',
            'Bearer token-2',
        ]);
    });

    it.each([401, 403])(
        'does not retry SSE OAuth after an HTTP %s response',
        async (status) => {
            const accessToken = vi.fn(async () => 'rejected-token');
            const fetchApi = vi.fn(async () =>
                new Response(
                    JSON.stringify({
                        code: status,
                        message: 'authorization rejected',
                    }),
                    {
                        status,
                        headers: { 'Content-Type': 'application/json' },
                    },
                ),
            );
            const alpaca = new Alpaca({
                accessToken,
                fetchApi,
                rateLimit: false,
            });

            await expect(
                alpaca.trading.subscribeActivities(
                    {},
                    { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
                ),
            ).rejects.toMatchObject({ status });
            expect(accessToken).toHaveBeenCalledOnce();
            expect(fetchApi).toHaveBeenCalledOnce();
        },
    );

    it('lets nested headers override the observable initial Last-Event-ID', async () => {
        let seenId: string | null = null;
        const api = new trading.EventsApi(
            new trading.Configuration({
                headers: { 'LAST-EVENT-ID': 'configured' },
                fetchApi: async (_url, init) => {
                    seenId = new Headers(init?.headers).get('Last-Event-ID');
                    return chunkedResponse([]);
                },
            }),
        );

        const stream = await api.subscribeToActivitiesSSE(
            {},
            {
                headers: { 'last-event-id': 'top-level' },
                requestInit: {
                    headers: { 'Last-Event-ID': 'nested' },
                },
                reconnect: false,
            },
        );

        expect(stream.lastEventId).toBe('nested');
        expect(seenId).toBe('nested');
        stream.close();
    });

    it('exposes a configured Last-Event-ID as initial subscription state', async () => {
        let seenId: string | null = null;
        const api = new trading.EventsApi(
            new trading.Configuration({
                headers: { 'LAST-EVENT-ID': 'configured' },
                fetchApi: async (_url, init) => {
                    seenId = new Headers(init?.headers).get('Last-Event-ID');
                    return chunkedResponse([]);
                },
            }),
        );

        const stream = await api.subscribeToActivitiesSSE(
            {},
            { reconnect: false },
        );

        expect(stream.lastEventId).toBe('configured');
        expect(seenId).toBe('configured');
        stream.close();
    });

    it('reports the URL rewritten by SSE pre middleware', async () => {
        const effectiveUrl = 'https://proxy.example.test/realtime/activities';
        let fetchedUrl: string | undefined;
        let openedUrl: string | undefined;
        const api = new trading.EventsApi(
            new trading.Configuration({
                middleware: [{
                    pre: async ({ init }) => ({ url: effectiveUrl, init }),
                }],
                fetchApi: async (url) => {
                    fetchedUrl = url;
                    return chunkedResponse([]);
                },
            }),
        );

        const stream = await api.subscribeToActivitiesSSE(
            {},
            {
                reconnect: false,
                onOpen: (connection) => {
                    openedUrl = connection.url;
                },
            },
        );

        expect(fetchedUrl).toBe(effectiveUrl);
        expect(stream.connection?.url).toBe(effectiveUrl);
        expect(openedUrl).toBe(effectiveUrl);
        stream.close();
    });

    it('does not call credential providers for explicit SSE auth headers', async () => {
        const apiKey = vi.fn(async () => {
            throw new Error('credential provider should not run');
        });
        const fetchApi = vi.fn(async () => chunkedResponse([]));
        const api = new trading.EventsApi(
            new trading.Configuration({
                apiKey,
                headers: {
                    'apca-api-key-id': 'configured-key',
                    'APCA-API-SECRET-KEY': 'configured-secret',
                },
                fetchApi,
            }),
        );

        const stream = await api.subscribeToActivitiesSSE(
            {},
            {
                headers: {
                    'APCA-API-KEY-ID': 'explicit-key',
                },
                requestInit: {
                    headers: {
                        'APCA-API-SECRET-KEY': 'explicit-secret',
                    },
                },
                reconnect: false,
            },
        );

        expect(apiKey).not.toHaveBeenCalled();
        const headers = new Headers(fetchApi.mock.calls[0]?.[1]?.headers);
        expect(headers.get('APCA-API-KEY-ID')).toBe('explicit-key');
        expect(headers.get('APCA-API-SECRET-KEY')).toBe('explicit-secret');
        stream.close();
    });

    it('does not call an access-token provider for explicit SSE Authorization', async () => {
        const accessToken = vi.fn(async () => {
            throw new Error('access-token provider should not run');
        });
        const fetchApi = vi.fn(async () => chunkedResponse([]));
        const api = new trading.EventsApi(
            new trading.Configuration({
                accessToken,
                headers: { authorization: 'Bearer configured' },
                fetchApi,
            }),
        );

        const stream = await api.subscribeToActivitiesSSE(
            {},
            {
                headers: {
                    AUTHORIZATION: 'Bearer explicit',
                },
                reconnect: false,
            },
        );

        expect(accessToken).not.toHaveBeenCalled();
        expect(
            new Headers(fetchApi.mock.calls[0]?.[1]?.headers).get(
                'Authorization',
            ),
        ).toBe('Bearer explicit');
        stream.close();
    });

    it.each([
        ['caller cancellation', 'abort'],
        ['connection timeout', 'connect-timeout'],
        ['maximum duration', 'max-duration'],
    ] as const)(
        'bounds a credential provider that never settles through %s',
        async (_label, mode) => {
            vi.useFakeTimers();
            try {
                const apiKey = vi.fn(
                    async () => new Promise<string>(() => {}),
                );
                const fetchApi = vi.fn(async () => chunkedResponse([]));
                const api = new trading.EventsApi(
                    new trading.Configuration({ apiKey, fetchApi }),
                );
                const controller = new AbortController();
                const opening = api.subscribeToActivitiesSSE(
                    {},
                    {
                        signal:
                            mode === 'abort'
                                ? controller.signal
                                : undefined,
                        connectTimeoutMs:
                            mode === 'connect-timeout' ? 10 : undefined,
                        maxDurationMs:
                            mode === 'max-duration' ? 10 : undefined,
                        reconnect: false,
                    },
                );
                await Promise.resolve();

                if (mode === 'abort') {
                    const rejected = expect(opening).rejects.toMatchObject({
                        name: 'AbortError',
                    });
                    controller.abort(
                        new DOMException('cancelled', 'AbortError'),
                    );
                    await rejected;
                } else {
                    const rejected = expect(opening).rejects.toSatisfy(
                        (error: unknown) => {
                            const candidate = error as {
                                name?: string;
                                cause?: { name?: string };
                            };
                            return (
                                candidate.name === 'TimeoutError' ||
                                candidate.cause?.name === 'TimeoutError'
                            );
                        },
                    );
                    await vi.advanceTimersByTimeAsync(10);
                    await rejected;
                }
                expect(apiKey).toHaveBeenCalledOnce();
                expect(fetchApi).not.toHaveBeenCalled();
            } finally {
                vi.useRealTimers();
            }
        },
    );

    it('bounds and cancels oversized SSE error bodies', async () => {
        const cancel = vi.fn();
        const body = new Uint8Array(70 * 1024);
        const api = new marketData.CorporateActionsApi(
            new marketData.Configuration({
                fetchApi: async () =>
                    new Response(
                        new ReadableStream<Uint8Array>({
                            start(controller) {
                                controller.enqueue(body);
                            },
                            cancel,
                        }),
                        {
                            status: 503,
                            headers: {
                                'Content-Type': 'application/json',
                                'Retry-After': '1',
                                'X-Request-ID': 'request-id',
                            },
                        },
                    ),
            }),
        );

        await expect(
            api.subscribeToCorporateActionsEventsSSE(
                {},
                { reconnect: false, maxErrorBodyBytes: 1024 },
            ),
        ).rejects.toMatchObject({
            status: 503,
            retryAfterMs: 1000,
            requestId: 'request-id',
        });
        expect(cancel).toHaveBeenCalledOnce();
    });

    it('uses the default connection deadline for a non-2xx body that never ends', async () => {
        vi.useFakeTimers();
        const cancel = vi.fn();
        try {
            const api = new marketData.CorporateActionsApi(
                new marketData.Configuration({
                    fetchApi: async () =>
                        new Response(
                            new ReadableStream<Uint8Array>({
                                start(controller) {
                                    controller.enqueue(
                                        new TextEncoder().encode('{"message":"partial'),
                                    );
                                },
                                cancel,
                            }),
                            {
                                status: 503,
                                headers: { 'X-Request-ID': 'request-id' },
                            },
                        ),
                }),
            );

            const opening = api.subscribeToCorporateActionsEventsSSE(
                {},
                {
                    reconnect: false,
                    maxErrorBodyBytes: 1024,
                },
            );
            const rejected = expect(opening).rejects.toMatchObject({
                status: 503,
                requestId: 'request-id',
            });

            await vi.advanceTimersByTimeAsync(30_000);
            await rejected;
            expect(cancel).toHaveBeenCalledOnce();
        } finally {
            vi.useRealTimers();
        }
    });

    it('deserializes snake_case activity detail unions into typed models', async () => {
        const api = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async () =>
                    chunkedResponse([
                        'data: {"activity_type":"TRD","at":"2026-01-02T14:43:59Z","currency":"USD","event_id":"evt-1","executed_at":"2026-01-02T14:43:59Z","ref_id":"ref-1","settle_date":"2026-01-05","status":"executed","details":{"asset_id":"asset-1","cum_qty":"1","execution_type":"fill","leaves_qty":"0","order_id":"order-1","order_status":"filled","side":"buy","symbol":"AAPL"}}\n\n',
                    ]),
            }),
        );

        const stream = await api.subscribeToActivitiesSSE(
            {},
            { reconnect: false },
        );

        await expect(collect(stream)).resolves.toEqual([
            expect.objectContaining({
                activityType: 'TRD',
                details: expect.objectContaining({
                    assetId: 'asset-1',
                    cumQty: '1',
                    orderId: 'order-1',
                    symbol: 'AAPL',
                }),
            }),
        ]);
    });

    it('preserves string-valued dividend flags through the activity SSE client', async () => {
        const api = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async () =>
                    chunkedResponse([
                        'data: {"activity_type":"DIV","activity_subtype":"CDIV","at":"2026-01-02T14:43:59Z","currency":"USD","event_id":"evt-div-1","executed_at":"2026-01-02T14:43:59Z","ref_id":"ref-div-1","settle_date":"2026-01-05","status":"executed","details":{"system_date":"2026-01-02","position_date":"2026-01-02","cusip":"037833100","rate":"0.24","foreign":"false","special":"true","symbol":"AAPL","cash_payout":"24","entitled_qty":"100"}}\n\n',
                    ]),
            }),
        );

        const stream = await api.subscribeToActivitiesSSE(
            {},
            { reconnect: false },
        );

        await expect(collect(stream)).resolves.toEqual([
            expect.objectContaining({
                activityType: 'DIV',
                activitySubtype: 'CDIV',
                details: expect.objectContaining({
                    foreign: 'false',
                    special: 'true',
                }),
            }),
        ]);
    });

    it('strips SSE-only deserialization options from fetch RequestInit', async () => {
        let seenInit: Record<string, unknown> | undefined;
        const api = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async (_url, init) => {
                    seenInit = init as Record<string, unknown>;
                    return chunkedResponse([]);
                },
            }),
        );

        const stream = await api.subscribeToActivitiesSSE(
            {},
            {
                deserializationFailure: 'skip',
                maxConsecutiveEventFailures: 5,
                onEventFailure: () => {},
                reconnect: false,
            },
        );

        expect(seenInit).toBeDefined();
        expect('deserializationFailure' in seenInit!).toBe(false);
        expect('maxConsecutiveEventFailures' in seenInit!).toBe(false);
        expect('onEventFailure' in seenInit!).toBe(false);
        stream.close();
    });

    it('skips unknown or incomplete corporate-action discriminators and delivers following valid events on the same connection', async () => {
        const failures: SseDeserializationError[] = [];
        const validEvent = {
            action: 'insert',
            at: '2026-09-25T12:00:00Z',
            event_id: '01K00000000000000000000003',
            event_type: 'cash_dividend_corporateaction_event',
            region: 'us',
            ca: {
                id: 'ca-id-1',
                process_date: '2026-09-25',
                cusip: '037833100',
                ex_date: '2026-09-25',
                foreign: false,
                rate: '0.24',
                special: false,
                symbol: 'AAPL',
            },
        };
        const fetchApi = vi.fn(async () =>
            chunkedResponse([
                'id: 01K00000000000000000000001\ndata: {"event_type":"future_corporateaction_event","ca":{}}\n\n' +
                    'id: 01K00000000000000000000002\ndata: {"event_type":"cash_dividend_corporateaction_event"}\n\n' +
                    `id: 01K00000000000000000000003\ndata: ${JSON.stringify(validEvent)}\n\n`,
            ]),
        );
        const api = new marketData.CorporateActionsApi(
            new marketData.Configuration({ fetchApi }),
        );

        const stream = await api.subscribeToCorporateActionsEventsSSE(
            { untilId: '01K00000000000000000000003' },
            {
                onEventFailure: (error) => failures.push(error),
            },
        );

        const events = await collect(stream);
        expect(fetchApi).toHaveBeenCalledOnce();
        expect(events).toHaveLength(1);
        expect(events[0]?.eventType).toBe('cash_dividend_corporateaction_event');
        expect(stream.lastEventId).toBe('01K00000000000000000000003');
        expect(failures.map((error) => error.eventId)).toEqual([
            '01K00000000000000000000001',
            '01K00000000000000000000002',
        ]);
        expect(failures[0]?.cause).toBeInstanceOf(TypeError);
        expect(failures[1]?.cause).toBeInstanceOf(TypeError);
        await expect(stream.closed).resolves.toEqual({ reason: 'eof' });
    });

    it('rejects null, array, and scalar JSON SSE payloads across trading and market-data streams instead of yielding null or partial models', async () => {
        const tradingFailures: SseDeserializationError[] = [];
        const validActivity = {
            activity_type: 'TRD',
            at: '2026-01-02T14:43:59Z',
            currency: 'USD',
            event_id: 'evt-valid',
            executed_at: '2026-01-02T14:43:59Z',
            ref_id: 'ref-1',
            settle_date: '2026-01-05',
            status: 'executed',
            details: {
                asset_id: 'asset-1',
                cum_qty: '1',
                execution_type: 'fill',
                leaves_qty: '0',
                order_id: 'order-1',
                order_status: 'filled',
                side: 'buy',
                symbol: 'AAPL',
            },
        };
        const tradingApi = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async () =>
                    chunkedResponse([
                        'id: evt-null\ndata: null\n\n' +
                            'id: evt-array\ndata: []\n\n' +
                            'id: evt-string\ndata: "ping"\n\n' +
                            'id: evt-number\ndata: 123\n\n' +
                            `id: evt-valid\ndata: ${JSON.stringify(validActivity)}\n\n`,
                    ]),
            }),
        );

        const activityStream = await tradingApi.subscribeToActivitiesSSE(
            { untilId: 'evt-valid' },
            {
                onEventFailure: (error) => tradingFailures.push(error),
            },
        );
        const activities = await collect(activityStream);
        expect(activities).toHaveLength(1);
        expect(activities[0]?.eventId).toBe('evt-valid');
        expect(activityStream.lastEventId).toBe('evt-valid');
        expect(tradingFailures.map((error) => error.eventId)).toEqual([
            'evt-null',
            'evt-array',
            'evt-string',
            'evt-number',
        ]);
        for (const failure of tradingFailures) {
            expect(failure.cause).toBeInstanceOf(TypeError);
        }

        const marketDataFailures: SseDeserializationError[] = [];
        const validCorporateAction = {
            action: 'insert',
            at: '2026-09-25T12:00:00Z',
            event_id: '01K00000000000000000000010',
            event_type: 'cash_dividend_corporateaction_event',
            region: 'us',
            ca: {
                id: 'ca-id-1',
                process_date: '2026-09-25',
                cusip: '037833100',
                ex_date: '2026-09-25',
                foreign: false,
                rate: '0.24',
                special: false,
                symbol: 'AAPL',
            },
        };
        const corporateActionsApi = new marketData.CorporateActionsApi(
            new marketData.Configuration({
                fetchApi: async () =>
                    chunkedResponse([
                        'id: ca-null\ndata: null\n\n' +
                            'id: ca-array\ndata: [1,2]\n\n' +
                            `id: 01K00000000000000000000010\ndata: ${JSON.stringify(validCorporateAction)}\n\n`,
                    ]),
            }),
        );

        const caStream =
            await corporateActionsApi.subscribeToCorporateActionsEventsSSE(
                { untilId: '01K00000000000000000000010' },
                {
                    onEventFailure: (error) => marketDataFailures.push(error),
                },
            );
        const actions = await collect(caStream);
        expect(actions).toHaveLength(1);
        expect(actions[0]?.eventId).toBe('01K00000000000000000000010');
        expect(marketDataFailures.map((error) => error.eventId)).toEqual([
            'ca-null',
            'ca-array',
        ]);
        for (const failure of marketDataFailures) {
            expect(failure.cause).toBeInstanceOf(TypeError);
        }

        const terminateStream =
            await corporateActionsApi.subscribeToCorporateActionsEventsSSE(
                { untilId: '01K00000000000000000000010' },
                {
                    deserializationFailure: 'terminate',
                },
            );
        await expect(collect(terminateStream)).rejects.toBeInstanceOf(
            SseDeserializationError,
        );
        expect(terminateStream.lastEventId).toBeUndefined();
    });

    it.each([
        [false, 'https://stream.data.alpaca.markets'],
        [true, 'https://stream.data.sandbox.alpaca.markets'],
    ])(
        'selects the corporate-actions operation host (sandbox=%s)',
        async (sandbox, expectedHost) => {
            let seenUrl = '';
            let seenInit: RequestInit | undefined;
            const api = new marketData.CorporateActionsApi(
                new marketData.Configuration({
                    sandbox,
                    fetchApi: async (url, init) => {
                        seenUrl = String(url);
                        seenInit = init;
                        return chunkedResponse([]);
                    },
                }),
            );

            const stream = await api.subscribeToCorporateActionsEventsSSE(
                { lastEventId: 'resume-from-here' },
                { reconnect: false },
            );

            expect(seenUrl).toBe(
                `${expectedHost}/v1beta1/events/corporate-actions`,
            );
            expect(new Headers(seenInit?.headers).get('Last-Event-Id')).toBe(
                'resume-from-here',
            );
            stream.close();
        },
    );

    it('extracts JSON event_id cursors when SSE id lines are absent across trading and market-data streams', async () => {
        const seenTradingIds: Array<string | null> = [];
        let tradingAttempt = 0;
        const tradingApi = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async (_url, init) => {
                    seenTradingIds.push(
                        new Headers(init?.headers).get('Last-Event-ID'),
                    );
                    tradingAttempt += 1;
                    if (tradingAttempt === 1) {
                        return chunkedResponse([
                            `data: ${validActivityPayload('01J00000000000000000000001')}\n\n`,
                        ]);
                    }
                    return new Response(null, { status: 204 });
                },
            }),
        );

        const activityStream = await tradingApi.subscribeToActivitiesSSE(
            {},
            { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
        );
        const activityMessages = await collect(activityStream.messages());
        expect(activityMessages).toHaveLength(1);
        expect(activityMessages[0]?.id).toBe('01J00000000000000000000001');
        expect(activityStream.lastEventId).toBe('01J00000000000000000000001');
        expect(seenTradingIds).toEqual([null, '01J00000000000000000000001']);

        const caFailures: SseDeserializationError[] = [];
        const seenCaIds: Array<string | null> = [];
        let caAttempt = 0;
        const validCa = {
            action: 'insert',
            at: '2026-09-25T12:00:00Z',
            event_id: '01K00000000000000000000002',
            event_type: 'cash_dividend_corporateaction_event',
            region: 'us',
            ca: {
                id: 'ca-id-1',
                process_date: '2026-09-25',
                cusip: '037833100',
                ex_date: '2026-09-25',
                foreign: false,
                rate: '0.24',
                special: false,
                symbol: 'AAPL',
            },
        };
        const caApi = new marketData.CorporateActionsApi(
            new marketData.Configuration({
                fetchApi: async (_url, init) => {
                    seenCaIds.push(
                        new Headers(init?.headers).get('Last-Event-ID'),
                    );
                    caAttempt += 1;
                    if (caAttempt === 1) {
                        return chunkedResponse([
                            'data: {"event_id":"01K00000000000000000000001","event_type":"future_corporateaction_event","ca":{}}\n\n',
                        ]);
                    }
                    if (caAttempt === 2) {
                        return chunkedResponse([
                            `data: ${JSON.stringify(validCa)}\n\n`,
                        ]);
                    }
                    return new Response(null, { status: 204 });
                },
            }),
        );

        const caStream = await caApi.subscribeToCorporateActionsEventsSSE(
            {},
            {
                reconnect: { initialDelayMs: 0, maxDelayMs: 0 },
                onEventFailure: (error) => caFailures.push(error),
            },
        );
        const caMessages = await collect(caStream.messages());
        expect(caMessages).toHaveLength(1);
        expect(caMessages[0]?.id).toBe('01K00000000000000000000002');
        expect(caStream.lastEventId).toBe('01K00000000000000000000002');
        expect(caFailures.map((error) => error.eventId)).toEqual([
            '01K00000000000000000000001',
        ]);
        expect(seenCaIds).toEqual([
            null,
            '01K00000000000000000000001',
            '01K00000000000000000000002',
        ]);
    });

    it('strips since and since_id only on active Last-Event-Id reconnects while preserving initial and pre-event queries', async () => {
        const tradingRequests: Array<{ url: URL; lastEventId: string | null }> =
            [];
        let tradingCall = 0;
        const tradingApi = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async (url, init) => {
                    tradingRequests.push({
                        url: new URL(String(url)),
                        lastEventId: new Headers(init?.headers).get(
                            'Last-Event-ID',
                        ),
                    });
                    tradingCall += 1;
                    if (tradingCall === 1) {
                        // Drop before first event: lastEventId is still undefined.
                        return chunkedResponse([]);
                    }
                    if (tradingCall === 2) {
                        return chunkedResponse([
                            `data: ${validActivityPayload('01J00000000000000000000010')}\n\n`,
                        ]);
                    }
                    return new Response(null, { status: 204 });
                },
            }),
        );

        const since = new Date('2026-01-01T00:00:00.000Z');
        const tradingStream = await tradingApi.subscribeToActivitiesSSE(
            { since },
            { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
        );
        await expect(collect(tradingStream)).resolves.toHaveLength(1);
        expect(tradingRequests).toHaveLength(3);
        expect(tradingRequests[0]?.url.searchParams.get('since')).toBe(
            since.toISOString(),
        );
        expect(tradingRequests[0]?.lastEventId).toBeNull();
        // Pre-first-event reconnect preserves since because no event_id exists yet.
        expect(tradingRequests[1]?.url.searchParams.get('since')).toBe(
            since.toISOString(),
        );
        expect(tradingRequests[1]?.lastEventId).toBeNull();
        // Post-event reconnect strips since and resumes via Last-Event-ID.
        expect(tradingRequests[2]?.url.searchParams.has('since')).toBe(false);
        expect(tradingRequests[2]?.lastEventId).toBe(
            '01J00000000000000000000010',
        );

        // Initial call with both since and Last-Event-ID does not mask server validation.
        let initialCombinedUrl: URL | undefined;
        const combinedApi = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async (url) => {
                    initialCombinedUrl = new URL(String(url));
                    return chunkedResponse([]);
                },
            }),
        );
        const combined = await combinedApi.subscribeToActivitiesSSE(
            { since },
            {
                headers: { 'Last-Event-Id': 'explicit-initial' },
                reconnect: false,
            },
        );
        expect(initialCombinedUrl?.searchParams.get('since')).toBe(
            since.toISOString(),
        );
        combined.close();

        // Market-data corporate actions strips since_id while retaining region/type filters.
        const caRequests: Array<{ url: URL; lastEventId: string | null }> = [];
        let caCall = 0;
        const validCa = {
            action: 'insert',
            at: '2026-09-25T12:00:00Z',
            event_id: '01K00000000000000000000020',
            event_type: 'cash_dividend_corporateaction_event',
            region: 'us',
            ca: {
                id: 'ca-id-2',
                process_date: '2026-09-25',
                cusip: '037833100',
                ex_date: '2026-09-25',
                foreign: false,
                rate: '0.24',
                special: false,
                symbol: 'AAPL',
            },
        };
        const caApi = new marketData.CorporateActionsApi(
            new marketData.Configuration({
                fetchApi: async (url, init) => {
                    caRequests.push({
                        url: new URL(String(url)),
                        lastEventId: new Headers(init?.headers).get(
                            'Last-Event-ID',
                        ),
                    });
                    caCall += 1;
                    if (caCall === 1) {
                        return chunkedResponse([
                            `data: ${JSON.stringify(validCa)}\n\n`,
                        ]);
                    }
                    return new Response(null, { status: 204 });
                },
            }),
        );
        const caStream = await caApi.subscribeToCorporateActionsEventsSSE(
            {
                sinceId: '01K00000000000000000000000',
                region: 'us',
                type: ['cash_dividend_corporateaction_event'],
            },
            { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
        );
        await expect(collect(caStream)).resolves.toHaveLength(1);
        expect(caRequests).toHaveLength(2);
        expect(caRequests[0]?.url.searchParams.get('since_id')).toBe(
            '01K00000000000000000000000',
        );
        expect(caRequests[1]?.url.searchParams.has('since_id')).toBe(false);
        expect(caRequests[1]?.url.searchParams.get('region')).toBe('us');
        expect(caRequests[1]?.url.searchParams.get('type')).toBe(
            'cash_dividend_corporateaction_event',
        );
        expect(caRequests[1]?.lastEventId).toBe('01K00000000000000000000020');
    });

    it('auto-recovers from slow-consumer drop comments on live streams and bounds inclusive-replay livelocks', async () => {
        const comments: string[] = [];
        const reconnects: Array<{ lastEventId?: string; error?: unknown }> = [];
        const seenIds: Array<string | null> = [];
        let call = 0;
        const api = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async (_url, init) => {
                    seenIds.push(
                        new Headers(init?.headers).get('Last-Event-ID'),
                    );
                    call += 1;
                    if (call === 1) {
                        // Post-gap event 01J...99 in the same chunk must NOT be yielded or committed.
                        return chunkedResponse([
                            `data: ${validActivityPayload('01J00000000000000000000001')}\n\n` +
                                ': you are reading too slowly, dropped 10000 messages\n\n' +
                                `data: ${validActivityPayload('01J00000000000000000000099')}\n\n`,
                        ]);
                    }
                    if (call === 2) {
                        return chunkedResponse([
                            `data: ${validActivityPayload('01J00000000000000000000001')}\n\n` +
                                `data: ${validActivityPayload('01J00000000000000000000002')}\n\n`,
                        ]);
                    }
                    return new Response(null, { status: 204 });
                },
            }),
        );

        const stream = await api.subscribeToActivitiesSSE(
            {},
            {
                reconnect: { initialDelayMs: 0, maxDelayMs: 0 },
                onComment: (comment) => comments.push(comment),
                onReconnect: (event) =>
                    reconnects.push({
                        lastEventId: event.lastEventId,
                        error: event.error,
                    }),
            },
        );
        const events = await collect(stream);
        expect(events.map((event) => event.eventId)).toEqual([
            '01J00000000000000000000001',
            '01J00000000000000000000001',
            '01J00000000000000000000002',
        ]);
        expect(comments).toEqual([
            'you are reading too slowly, dropped 10000 messages',
        ]);
        expect(reconnects[0]?.lastEventId).toBe('01J00000000000000000000001');
        expect(reconnects[0]?.error).toBeInstanceOf(SseProtocolError);
        expect(seenIds).toEqual([
            null,
            '01J00000000000000000000001',
            '01J00000000000000000000002',
        ]);

        // Repeated inclusive replay of the same cursor followed by drop must honor maxAttempts (no livelock).
        const livelockFetch = vi.fn(async () =>
            chunkedResponse([
                `data: ${validActivityPayload('01J00000000000000000000001')}\n\n` +
                    ': you are reading too slowly, dropped 500 messages\n\n',
            ]),
        );
        const livelockApi = new trading.EventsApi(
            new trading.Configuration({ fetchApi: livelockFetch }),
        );
        const livelockStream = await livelockApi.subscribeToActivitiesSSE(
            {},
            {
                reconnect: {
                    initialDelayMs: 0,
                    maxDelayMs: 0,
                    maxAttempts: 2,
                },
            },
        );
        await expect(collect(livelockStream)).rejects.toBeInstanceOf(
            SseProtocolError,
        );
        await expect(livelockStream.closed).resolves.toMatchObject({
            reason: 'error',
            error: expect.any(SseProtocolError),
        });
        expect(livelockFetch).toHaveBeenCalledTimes(3);
    });

    it('fails closed on slow-consumer drop and internal server error comments on bounded streams, and reconnects on live server error comments', async () => {
        const boundedDropApi = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async () =>
                    chunkedResponse([
                        ': you are reading too slowly, dropped 5 messages\n\n',
                    ]),
            }),
        );
        const boundedDrop = await boundedDropApi.subscribeToActivitiesSSE({
            sinceId: '01J00000000000000000000001',
            untilId: '01J00000000000000000000099',
        });
        await expect(collect(boundedDrop)).rejects.toBeInstanceOf(
            SseProtocolError,
        );
        await expect(boundedDrop.closed).resolves.toMatchObject({
            reason: 'error',
            error: expect.any(SseProtocolError),
        });

        const boundedErrorApi = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async () =>
                    chunkedResponse([': internal server error\n\n']),
            }),
        );
        const boundedError = await boundedErrorApi.subscribeToActivitiesSSE({
            sinceId: '01J00000000000000000000001',
            untilId: '01J00000000000000000000099',
        });
        await expect(collect(boundedError)).rejects.toBeInstanceOf(
            SseProtocolError,
        );
        await expect(boundedError.closed).resolves.toMatchObject({
            reason: 'error',
            error: expect.any(SseProtocolError),
        });

        // Live reconnectable stream recovers after `: internal server error`.
        let liveCall = 0;
        const liveApi = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async () => {
                    liveCall += 1;
                    if (liveCall === 1) {
                        return chunkedResponse([
                            `data: ${validActivityPayload('01J00000000000000000000001')}\n\n` +
                                ': internal server error\n\n',
                        ]);
                    }
                    if (liveCall === 2) {
                        return chunkedResponse([
                            `data: ${validActivityPayload('01J00000000000000000000002')}\n\n`,
                        ]);
                    }
                    return new Response(null, { status: 204 });
                },
            }),
        );
        const liveStream = await liveApi.subscribeToActivitiesSSE(
            {},
            { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
        );
        const liveEvents = await collect(liveStream);
        expect(liveEvents.map((event) => event.eventId)).toEqual([
            '01J00000000000000000000001',
            '01J00000000000000000000002',
        ]);
        expect(liveCall).toBe(3);

        // If onComment closes the stream, abort wins cleanly over comment error handling.
        let closingStream!: SseSubscription<trading.ActivityEventV2>;
        const closingApi = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async () =>
                    chunkedResponse([': internal server error\n\n']),
            }),
        );
        closingStream = await closingApi.subscribeToActivitiesSSE(
            {
                sinceId: '01J00000000000000000000001',
                untilId: '01J00000000000000000000099',
            },
            {
                onComment: () => closingStream.close(),
            },
        );
        await expect(collect(closingStream)).resolves.toEqual([]);
        await expect(closingStream.closed).resolves.toEqual({
            reason: 'aborted',
        });
    });

    it('enforces deep SSE model validation on activities and corporate actions while keeping unknown NTA subtypes with system_date forward-compatible', async () => {
        const tradingFailures: SseDeserializationError[] = [];
        const forwardCompatibleNta = {
            activity_type: 'FUTURE_NTA',
            at: '2026-01-02T14:43:59Z',
            currency: 'USD',
            event_id: '01J00000000000000000000050',
            executed_at: '2026-01-02T14:43:59Z',
            ref_id: 'ref-future',
            settle_date: '2026-01-05',
            status: 'executed',
            details: {
                system_date: '2026-01-02',
            },
        };
        const badDetails = {
            ...forwardCompatibleNta,
            event_id: '01J00000000000000000000051',
            details: {},
        };
        const badAsset = {
            ...forwardCompatibleNta,
            event_id: '01J00000000000000000000052',
            asset: 'not-an-object',
        };
        const badDate = {
            ...forwardCompatibleNta,
            event_id: '01J00000000000000000000053',
            at: 'not-a-timestamp',
        };
        const nullDate = {
            ...forwardCompatibleNta,
            event_id: '01J00000000000000000000054',
            settle_date: null,
        };
        const nullLeafSystemDate = {
            ...forwardCompatibleNta,
            event_id: '01J00000000000000000000055',
            details: { system_date: null },
        };
        const badLeafAssetScalar = {
            ...forwardCompatibleNta,
            event_id: '01J00000000000000000000056',
            asset: { symbol: 123 },
        };
        const badLeafGroupIdScalar = {
            ...forwardCompatibleNta,
            event_id: '01J00000000000000000000057',
            details: {
                system_date: '2026-01-02',
                group_id: 123,
            },
        };
        const badTrdLeafScalar = {
            ...forwardCompatibleNta,
            activity_type: 'FILL',
            event_id: '01J00000000000000000000058',
            details: {
                asset_id: 'asset-1',
                cum_qty: 1,
                execution_type: 'fill',
                leaves_qty: '0',
                order_id: 'order-1',
                order_status: 'filled',
                side: 'buy',
                symbol: 'AAPL',
            },
        };
        const tradingApi = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async () =>
                    chunkedResponse([
                        'data: {}\n\n' +
                            `data: ${JSON.stringify(badDetails)}\n\n` +
                            `data: ${JSON.stringify(badAsset)}\n\n` +
                            `data: ${JSON.stringify(badDate)}\n\n` +
                            `data: ${JSON.stringify(nullDate)}\n\n` +
                            `data: ${JSON.stringify(nullLeafSystemDate)}\n\n` +
                            `data: ${JSON.stringify(badLeafAssetScalar)}\n\n` +
                            `data: ${JSON.stringify(badLeafGroupIdScalar)}\n\n` +
                            `data: ${JSON.stringify(badTrdLeafScalar)}\n\n` +
                            `data: ${JSON.stringify(forwardCompatibleNta)}\n\n`,
                    ]),
            }),
        );
        const activityStream = await tradingApi.subscribeToActivitiesSSE(
            { untilId: '01J00000000000000000000050' },
            { onEventFailure: (error) => tradingFailures.push(error) },
        );
        const activities = await collect(activityStream);
        expect(activities).toHaveLength(1);
        expect(activities[0]?.eventId).toBe('01J00000000000000000000050');
        expect(tradingFailures.map((error) => error.eventId)).toEqual([
            undefined,
            '01J00000000000000000000051',
            '01J00000000000000000000052',
            '01J00000000000000000000053',
            '01J00000000000000000000054',
            '01J00000000000000000000055',
            '01J00000000000000000000056',
            '01J00000000000000000000057',
            '01J00000000000000000000058',
        ]);

        const caFailures: SseDeserializationError[] = [];
        const baseCa = {
            action: 'insert',
            at: '2026-09-25T12:00:00Z',
            event_id: '01K00000000000000000000060',
            event_type: 'cash_dividend_corporateaction_event',
            region: 'us',
            ca: {
                id: 'ca-id-1',
                process_date: '2026-09-25',
                cusip: '037833100',
                ex_date: '2026-09-25',
                foreign: false,
                rate: '0.24',
                special: false,
                symbol: 'AAPL',
            },
        };
        const caEmptyPayload = {
            ...baseCa,
            event_id: '01K00000000000000000000061',
            ca: {},
        };
        const caInvalidAction = {
            ...baseCa,
            event_id: '01K00000000000000000000062',
            action: 'bogus_action',
        };
        const caInvalidNestedDate = {
            ...baseCa,
            event_id: '01K00000000000000000000063',
            ca: { ...baseCa.ca, ex_date: 'invalid-date' },
        };
        const caNonObjectPayload = {
            ...baseCa,
            event_id: '01K00000000000000000000064',
            ca: 'not-an-object',
        };
        const caNullNestedDate = {
            ...baseCa,
            event_id: '01K00000000000000000000065',
            ca: { ...baseCa.ca, ex_date: null },
        };
        const caStringInsteadOfBoolean = {
            ...baseCa,
            event_id: '01K00000000000000000000066',
            ca: { ...baseCa.ca, foreign: 'false' },
        };
        const caBadReorgMovementsItem = {
            action: 'insert',
            at: '2026-09-25T12:00:00Z',
            event_id: '01K00000000000000000000067',
            event_type: 'reorganization_corporateaction_event',
            region: 'us',
            ca: {
                id: 'reorg-1',
                process_date: '2026-09-25',
                cusip: '037833100',
                effective_date: '2026-09-25',
                symbol: 'AAPL',
                stock_movements: [{}],
            },
        };
        const caBadReorgMovementsType = {
            ...caBadReorgMovementsItem,
            event_id: '01K00000000000000000000068',
            ca: {
                ...caBadReorgMovementsItem.ca,
                stock_movements: 'not-an-array',
            },
        };
        const caApi = new marketData.CorporateActionsApi(
            new marketData.Configuration({
                fetchApi: async () =>
                    chunkedResponse([
                        `data: ${JSON.stringify(caEmptyPayload)}\n\n` +
                            `data: ${JSON.stringify(caInvalidAction)}\n\n` +
                            `data: ${JSON.stringify(caInvalidNestedDate)}\n\n` +
                            `data: ${JSON.stringify(caNonObjectPayload)}\n\n` +
                            `data: ${JSON.stringify(caNullNestedDate)}\n\n` +
                            `data: ${JSON.stringify(caStringInsteadOfBoolean)}\n\n` +
                            `data: ${JSON.stringify(caBadReorgMovementsItem)}\n\n` +
                            `data: ${JSON.stringify(caBadReorgMovementsType)}\n\n` +
                            `data: ${JSON.stringify(baseCa)}\n\n`,
                    ]),
            }),
        );
        const caStream = await caApi.subscribeToCorporateActionsEventsSSE(
            { untilId: '01K00000000000000000000060' },
            { onEventFailure: (error) => caFailures.push(error) },
        );
        const caEvents = await collect(caStream);
        expect(caEvents).toHaveLength(1);
        expect(caEvents[0]?.eventId).toBe('01K00000000000000000000060');
        expect(caFailures.map((error) => error.eventId)).toEqual([
            '01K00000000000000000000061',
            '01K00000000000000000000062',
            '01K00000000000000000000063',
            '01K00000000000000000000064',
            '01K00000000000000000000065',
            '01K00000000000000000000066',
            '01K00000000000000000000067',
            '01K00000000000000000000068',
        ]);
    });

    it('rejects invalid inline enum values on required and optional strict SSE model fields', async () => {
        const baseActivity = {
            at: '2026-01-02T14:43:59Z',
            currency: 'USD',
            executed_at: '2026-01-02T14:43:59Z',
            ref_id: 'ref-enum',
            settle_date: '2026-01-05',
            status: 'executed',
        };
        const validFillDetails = {
            asset_id: 'asset-1',
            cum_qty: '1',
            execution_type: 'fill',
            leaves_qty: '0',
            order_id: 'order-1',
            order_status: 'filled',
            side: 'buy',
            symbol: 'AAPL',
        };
        const badSide = {
            ...baseActivity,
            activity_type: 'FILL',
            event_id: '01J00000000000000000000201',
            details: { ...validFillDetails, side: 'hold' },
        };
        const badExecutionType = {
            ...baseActivity,
            activity_type: 'FILL',
            event_id: '01J00000000000000000000202',
            details: { ...validFillDetails, execution_type: 'bogus' },
        };
        const badDividendForeign = {
            ...baseActivity,
            activity_type: 'DIV',
            activity_subtype: 'CDIV',
            event_id: '01J00000000000000000000203',
            details: {
                system_date: '2026-01-02',
                position_date: '2026-01-02',
                cusip: '037833100',
                rate: '0.24',
                foreign: 'banana',
                special: 'false',
                symbol: 'AAPL',
                cash_payout: '24',
                entitled_qty: '100',
            },
        };
        const validFill = {
            ...baseActivity,
            activity_type: 'FILL',
            event_id: '01J00000000000000000000204',
            details: validFillDetails,
        };

        const tradingFailures: SseDeserializationError[] = [];
        const tradingApi = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async () =>
                    chunkedResponse([
                        `data: ${JSON.stringify(badSide)}\n\n` +
                            `data: ${JSON.stringify(badExecutionType)}\n\n` +
                            `data: ${JSON.stringify(badDividendForeign)}\n\n` +
                            `data: ${JSON.stringify(validFill)}\n\n`,
                    ]),
            }),
        );
        const activityStream = await tradingApi.subscribeToActivitiesSSE(
            { untilId: '01J00000000000000000000204' },
            { onEventFailure: (err) => tradingFailures.push(err) },
        );
        const activities = await collect(activityStream);
        expect(activities.map((e) => e.eventId)).toEqual([
            '01J00000000000000000000204',
        ]);
        expect(tradingFailures.map((f) => f.eventId)).toEqual([
            '01J00000000000000000000201',
            '01J00000000000000000000202',
            '01J00000000000000000000203',
        ]);

        // Also rejects under deserializationFailure: "terminate".
        const terminatingApi = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async () =>
                    chunkedResponse([`data: ${JSON.stringify(badSide)}\n\n`]),
            }),
        );
        const terminatingStream = await terminatingApi.subscribeToActivitiesSSE(
            { untilId: '01J00000000000000000000204' },
            { deserializationFailure: 'terminate' },
        );
        await expect(collect(terminatingStream)).rejects.toBeInstanceOf(
            SseDeserializationError,
        );

        // Optional inline enums on Market Data corporate-action models (sub_type, lottery_type) and envelope eventType.
        const validCaDividend = {
            action: 'insert',
            at: '2026-09-25T12:00:00Z',
            event_id: '01K00000000000000000000210',
            event_type: 'cash_dividend_corporateaction_event',
            region: 'us',
            ca: {
                id: 'ca-id-1',
                process_date: '2026-09-25',
                cusip: '037833100',
                ex_date: '2026-09-25',
                foreign: false,
                rate: '0.24',
                special: false,
                sub_type: 'interest',
                symbol: 'AAPL',
            },
        };
        const badCaSubType = {
            ...validCaDividend,
            event_id: '01K00000000000000000000208',
            ca: { ...validCaDividend.ca, sub_type: 'bogus_sub_type' },
        };
        const badCaLotteryType = {
            action: 'insert',
            at: '2026-09-25T12:00:00Z',
            event_id: '01K00000000000000000000209',
            event_type: 'equity_partial_call_corporateaction_event',
            region: 'us',
            ca: {
                id: 'pc-1',
                process_date: '2026-09-25',
                symbol: 'AAPL',
                lottery_type: 'bogus_lottery',
            },
        };
        const caFailures: SseDeserializationError[] = [];
        const caApi = new marketData.CorporateActionsApi(
            new marketData.Configuration({
                fetchApi: async () =>
                    chunkedResponse([
                        `data: ${JSON.stringify(badCaSubType)}\n\n` +
                            `data: ${JSON.stringify(badCaLotteryType)}\n\n` +
                            `data: ${JSON.stringify(validCaDividend)}\n\n`,
                    ]),
            }),
        );
        const caStream = await caApi.subscribeToCorporateActionsEventsSSE(
            { untilId: '01K00000000000000000000210' },
            { onEventFailure: (err) => caFailures.push(err) },
        );
        const caEvents = await collect(caStream);
        expect(caEvents.map((e) => e.eventId)).toEqual([
            '01K00000000000000000000210',
        ]);
        expect(caFailures.map((f) => f.eventId)).toEqual([
            '01K00000000000000000000208',
            '01K00000000000000000000209',
        ]);
        expect(
            marketData.instanceOfCorporateActionEventCashDividend({
                ...caEvents[0]!,
                eventType: 'wrong_corporateaction_event',
            }),
        ).toBe(false);
    });

    it('rejects HTTP-header-unsafe or whitespace-only extracted JSON event_id values without poisoning reconnects', async () => {
        const seenRequests: Array<{
            since: string | null;
            lastEventId: string | null;
        }> = [];
        const failures: SseDeserializationError[] = [];
        let call = 0;

        const api = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async (url, init) => {
                    call += 1;
                    const parsed = new URL(String(url));
                    const headers = new Headers(init?.headers);
                    seenRequests.push({
                        since: parsed.searchParams.get('since'),
                        lastEventId: headers.get('Last-Event-ID'),
                    });
                    if (call === 1) {
                        return chunkedResponse([
                            `data: ${JSON.stringify({ event_id: 'bad\nid' })}\n\n` +
                                `data: ${JSON.stringify({ event_id: 'bad\rid' })}\n\n` +
                                `data: ${JSON.stringify({ event_id: 'bad\u0000id' })}\n\n` +
                                `data: ${JSON.stringify({ event_id: 'emoji🚀id' })}\n\n` +
                                `data: ${JSON.stringify({ event_id: '   ' })}\n\n`,
                        ]);
                    }
                    if (call === 2) {
                        return chunkedResponse([
                            `data: ${validActivityPayload('01J00000000000000000000077')}\n\n`,
                        ]);
                    }
                    return new Response(null, { status: 204 });
                },
            }),
        );

        const since = new Date('2026-01-02T00:00:00.000Z');
        const stream = await api.subscribeToActivitiesSSE(
            { since },
            {
                reconnect: { initialDelayMs: 0, maxDelayMs: 0 },
                onEventFailure: (error) => failures.push(error),
            },
        );

        const events = await collect(stream);
        expect(events.map((event) => event.eventId)).toEqual([
            '01J00000000000000000000077',
        ]);
        expect(failures).toHaveLength(5);
        expect(failures.map((error) => error.eventId)).toEqual([
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
        ]);
        // Call 2 had no valid Last-Event-ID yet, so `since` remained intact and Headers.set did not throw.
        // Call 3 resumed from valid cursor 01J...77, stripping `since` cleanly.
        expect(seenRequests).toEqual([
            { since: since.toISOString(), lastEventId: null },
            { since: since.toISOString(), lastEventId: null },
            { since: null, lastEventId: '01J00000000000000000000077' },
        ]);

        // Direct SseTransformContext.setEventId also ignores unsafe values.
        const raw = await SSEApiResponse.open(
            async () => ({
                response: chunkedResponse(['data: ok\n\n']),
                url: 'https://stream.example.test/events',
            }),
            (data, context) => {
                context?.setEventId('bad\nid');
                context?.setEventId('   ');
                return data;
            },
            { reconnect: false },
        );
        const directStream = await raw.value();
        await expect(collect(directStream)).resolves.toEqual(['ok']);
        expect(directStream.lastEventId).toBeUndefined();
    });

    it('counts ID-less post-reconnect messages as progress while preserving WHATWG sticky message.id', async () => {
        let call = 0;
        const raw = await SSEApiResponse.open(
            async (lastEventId, _signal, isReconnect) => {
                call += 1;
                if (call === 1) {
                    expect(lastEventId).toBeUndefined();
                    expect(isReconnect).toBe(false);
                    return {
                        response: chunkedResponse([
                            'id: evt-1\ndata: first\n\n',
                        ]),
                        url: 'https://stream.example.test/events',
                    };
                }
                if (call === 2) {
                    expect(lastEventId).toBe('evt-1');
                    expect(isReconnect).toBe(true);
                    // ID-less frame inherits sticky evt-1, then connection drops again.
                    return {
                        response: chunkedResponse(['data: second\n\n']),
                        url: 'https://stream.example.test/events',
                    };
                }
                if (call === 3) {
                    expect(lastEventId).toBe('evt-1');
                    expect(isReconnect).toBe(true);
                    return {
                        response: chunkedResponse([
                            'id: evt-2\ndata: third\n\n',
                        ]),
                        url: 'https://stream.example.test/events',
                    };
                }
                return {
                    response: new Response(null, { status: 204 }),
                    url: 'https://stream.example.test/events',
                };
            },
            (data) => data,
            {
                reconnect: {
                    initialDelayMs: 0,
                    maxDelayMs: 0,
                    maxAttempts: 1,
                },
            },
        );

        const stream = await raw.value();
        const messages = await collect(stream.messages());
        expect(messages).toEqual([
            { data: 'first', id: 'evt-1', event: undefined, retry: undefined },
            { data: 'second', id: 'evt-1', event: undefined, retry: undefined },
            { data: 'third', id: 'evt-2', event: undefined, retry: undefined },
        ]);
        expect(call).toBe(4);
    });

    it('retries initial open on bounded { since, until } queries, stops at EOF, and fails closed on mid-stream read errors without reconnecting', async () => {
        const since = new Date('2026-01-01T00:00:00.000Z');
        const until = new Date('2026-01-02T00:00:00.000Z');
        const seenBoundedCalls: Array<{
            since: string | null;
            until: string | null;
            lastEventId: string | null;
        }> = [];
        let openCall = 0;

        const eofApi = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async (url, init) => {
                    openCall += 1;
                    const parsed = new URL(String(url));
                    seenBoundedCalls.push({
                        since: parsed.searchParams.get('since'),
                        until: parsed.searchParams.get('until'),
                        lastEventId: new Headers(init?.headers).get(
                            'Last-Event-ID',
                        ),
                    });
                    if (openCall === 1) {
                        return new Response('unavailable', { status: 503 });
                    }
                    return chunkedResponse([
                        `data: ${validActivityPayload('01J00000000000000000000081')}\n\n`,
                    ]);
                },
            }),
        );

        const eofStream = await eofApi.subscribeToActivitiesSSE(
            { since, until },
            { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
        );
        const eofEvents = await collect(eofStream);
        expect(eofEvents.map((event) => event.eventId)).toEqual([
            '01J00000000000000000000081',
        ]);
        await expect(eofStream.closed).resolves.toEqual({ reason: 'eof' });
        expect(seenBoundedCalls).toEqual([
            {
                since: since.toISOString(),
                until: until.toISOString(),
                lastEventId: null,
            },
            {
                since: since.toISOString(),
                until: until.toISOString(),
                lastEventId: null,
            },
        ]);

        // Mid-body network failure on a bounded { since, until } query must fail closed
        // without issuing a second request with Last-Event-ID + since + until.
        let midBodyCalls = 0;
        const encoder = new TextEncoder();
        const midDropApi = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async () => {
                    midBodyCalls += 1;
                    let sentFirst = false;
                    return new Response(
                        new ReadableStream<Uint8Array>({
                            pull(controller) {
                                if (!sentFirst) {
                                    sentFirst = true;
                                    controller.enqueue(
                                        encoder.encode(
                                            `data: ${validActivityPayload('01J00000000000000000000082')}\n\n`,
                                        ),
                                    );
                                    return;
                                }
                                controller.error(
                                    new Error('socket reset mid-replay'),
                                );
                            },
                        }),
                        { headers: { 'Content-Type': 'text/event-stream' } },
                    );
                },
            }),
        );

        const midDropStream = await midDropApi.subscribeToActivitiesSSE(
            { since, until },
            { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
        );
        const receivedBeforeError: string[] = [];
        await expect(
            (async () => {
                for await (const event of midDropStream) {
                    if (event.eventId) receivedBeforeError.push(event.eventId);
                }
            })(),
        ).rejects.toThrow('socket reset mid-replay');
        expect(receivedBeforeError).toEqual(['01J00000000000000000000082']);
        expect(midBodyCalls).toBe(1);
        await expect(midDropStream.closed).resolves.toMatchObject({
            reason: 'error',
        });
    });

    it('resets reconnect budgets across sustained quiet-stream heartbeat recycles without bypassing rapid welcome-EOF or poison-event loops', async () => {
        vi.useFakeTimers();
        const encoder = new TextEncoder();
        try {
            let quietCalls = 0;
            const quietConnector = vi.fn(async () => {
                quietCalls += 1;
                if (quietCalls <= 4) {
                    return {
                        response: new Response(
                            new ReadableStream<Uint8Array>({
                                start(controller) {
                                    controller.enqueue(
                                        encoder.encode(': welcome\n\n'),
                                    );
                                    setTimeout(() => {
                                        controller.enqueue(
                                            encoder.encode(': heartbeat\n\n'),
                                        );
                                        controller.close();
                                    }, 5_000);
                                },
                            }),
                            { headers: { 'Content-Type': 'text/event-stream' } },
                        ),
                        url: 'https://stream.example.test/events',
                    };
                }
                return {
                    response: new Response(null, { status: 204 }),
                    url: 'https://stream.example.test/events',
                };
            });

            const quietRaw = await SSEApiResponse.open(
                quietConnector,
                (data) => data,
                {
                    reconnect: {
                        initialDelayMs: 100,
                        maxDelayMs: 100,
                        maxAttempts: 2,
                        maxElapsedMs: 500,
                    },
                },
                { reconnect: true },
            );
            const quietStream = await quietRaw.value();
            const quietDone = collect(quietStream);
            await vi.advanceTimersByTimeAsync(25_000);
            await expect(quietDone).resolves.toEqual([]);
            await expect(quietStream.closed).resolves.toEqual({ reason: 'eof' });
            expect(quietConnector).toHaveBeenCalledTimes(5);

            // Rapid < 5s welcome + EOF loop must NOT reset maxAttempts.
            const rapidConnector = vi.fn(async () => ({
                response: new Response(
                    new ReadableStream<Uint8Array>({
                        start(controller) {
                            controller.enqueue(encoder.encode(': welcome\n\n'));
                            setTimeout(() => {
                                controller.enqueue(
                                    encoder.encode(': heartbeat\n\n'),
                                );
                                controller.close();
                            }, 500);
                        },
                    }),
                    { headers: { 'Content-Type': 'text/event-stream' } },
                ),
                url: 'https://stream.example.test/events',
            }));
            const rapidRaw = await SSEApiResponse.open(
                rapidConnector,
                (data) => data,
                {
                    reconnect: {
                        initialDelayMs: 10,
                        maxDelayMs: 10,
                        maxAttempts: 2,
                    },
                },
                { reconnect: true },
            );
            const rapidStream = await rapidRaw.value();
            const rapidRejected = expect(
                collect(rapidStream),
            ).rejects.toBeInstanceOf(SseProtocolError);
            await vi.advanceTimersByTimeAsync(5_000);
            await rapidRejected;
            expect(rapidConnector).toHaveBeenCalledTimes(3);

            // Mid-chunk `: heartbeat` after >= 5s followed by a poison event must NOT reset retries.
            const poisonConnector = vi.fn(async () => ({
                response: new Response(
                    new ReadableStream<Uint8Array>({
                        start(controller) {
                            setTimeout(() => {
                                controller.enqueue(
                                    encoder.encode(
                                        ': heartbeat\n\nid: poison\ndata: not-json\n\n',
                                    ),
                                );
                                controller.close();
                            }, 5_000);
                        },
                    }),
                    { headers: { 'Content-Type': 'text/event-stream' } },
                ),
                url: 'https://stream.example.test/events',
            }));
            const poisonRaw = await SSEApiResponse.open(
                poisonConnector,
                (data) => JSON.parse(data),
                {
                    reconnect: {
                        initialDelayMs: 10,
                        maxDelayMs: 10,
                        maxAttempts: 2,
                    },
                    onEventFailure: () => {},
                },
                { reconnect: true },
            );
            const poisonStream = await poisonRaw.value();
            const poisonRejected = expect(
                collect(poisonStream),
            ).rejects.toBeInstanceOf(SseProtocolError);
            await vi.advanceTimersByTimeAsync(20_000);
            await poisonRejected;
            expect(poisonConnector).toHaveBeenCalledTimes(3);

            // Inclusive Last-Event-ID replay followed by >= 5s keepalive heartbeats
            // and clean proxy EOF MUST still count as a healthy quiet recycle.
            let replayCalls = 0;
            const seenLastEventIds: Array<string | undefined> = [];
            const replayQuietConnector = vi.fn(async (lastEventId?: string) => {
                replayCalls += 1;
                seenLastEventIds.push(lastEventId);
                if (replayCalls <= 5) {
                    const attemptNumber = replayCalls;
                    return {
                        response: new Response(
                            new ReadableStream<Uint8Array>({
                                start(controller) {
                                    controller.enqueue(
                                        encoder.encode(
                                            `id: evt-1\ndata: {"seq":1,"attempt":${attemptNumber}}\n\n`,
                                        ),
                                    );
                                    setTimeout(() => {
                                        controller.enqueue(
                                            encoder.encode(': heartbeat\n\n'),
                                        );
                                        controller.close();
                                    }, 5_000);
                                },
                            }),
                            { headers: { 'Content-Type': 'text/event-stream' } },
                        ),
                        url: 'https://stream.example.test/events',
                    };
                }
                return {
                    response: new Response(null, { status: 204 }),
                    url: 'https://stream.example.test/events',
                };
            });
            const replayQuietRaw = await SSEApiResponse.open(
                replayQuietConnector,
                (data) => JSON.parse(data) as { seq: number; attempt: number },
                {
                    reconnect: {
                        initialDelayMs: 100,
                        maxDelayMs: 100,
                        maxAttempts: 2,
                        maxElapsedMs: 500,
                    },
                },
                { reconnect: true },
            );
            const replayQuietStream = await replayQuietRaw.value();
            const replayQuietDone = collect(replayQuietStream);
            await vi.advanceTimersByTimeAsync(35_000);
            await expect(replayQuietDone).resolves.toEqual([
                { seq: 1, attempt: 1 },
                { seq: 1, attempt: 2 },
                { seq: 1, attempt: 3 },
                { seq: 1, attempt: 4 },
                { seq: 1, attempt: 5 },
            ]);
            await expect(replayQuietStream.closed).resolves.toEqual({
                reason: 'eof',
            });
            expect(replayQuietConnector).toHaveBeenCalledTimes(6);
            expect(seenLastEventIds).toEqual([
                undefined,
                'evt-1',
                'evt-1',
                'evt-1',
                'evt-1',
                'evt-1',
            ]);

            // >= 5s keepalive heartbeats followed by a slow-consumer drop comment
            // (with inclusive replay) must NOT reset maxAttempts.
            let slowDropCalls = 0;
            const slowDropConnector = vi.fn(async () => {
                slowDropCalls += 1;
                return {
                    response: new Response(
                        new ReadableStream<Uint8Array>({
                            start(controller) {
                                controller.enqueue(
                                    encoder.encode(
                                        'id: evt-1\ndata: {"seq":1}\n\n',
                                    ),
                                );
                                setTimeout(() => {
                                    controller.enqueue(
                                        encoder.encode(
                                            ': heartbeat\n\n: you are reading too slowly, dropped 3 messages\n\n',
                                        ),
                                    );
                                    controller.close();
                                }, 5_000);
                            },
                        }),
                        { headers: { 'Content-Type': 'text/event-stream' } },
                    ),
                    url: 'https://stream.example.test/events',
                };
            });
            const slowDropRaw = await SSEApiResponse.open(
                slowDropConnector,
                (data) => JSON.parse(data),
                {
                    reconnect: {
                        initialDelayMs: 10,
                        maxDelayMs: 10,
                        maxAttempts: 2,
                    },
                },
                { reconnect: true },
            );
            const slowDropStream = await slowDropRaw.value();
            const slowDropRejected = expect(
                collect(slowDropStream),
            ).rejects.toBeInstanceOf(SseProtocolError);
            await vi.advanceTimersByTimeAsync(30_000);
            await slowDropRejected;
            expect(slowDropCalls).toBe(3);

            // >= 5s keepalive heartbeats followed by `: internal server error`
            // must NOT reset maxAttempts.
            let serverErrCalls = 0;
            const serverErrConnector = vi.fn(async () => {
                serverErrCalls += 1;
                return {
                    response: new Response(
                        new ReadableStream<Uint8Array>({
                            start(controller) {
                                setTimeout(() => {
                                    controller.enqueue(
                                        encoder.encode(
                                            ': heartbeat\n\n: internal server error\n\n',
                                        ),
                                    );
                                    controller.close();
                                }, 5_000);
                            },
                        }),
                        { headers: { 'Content-Type': 'text/event-stream' } },
                    ),
                    url: 'https://stream.example.test/events',
                };
            });
            const serverErrRaw = await SSEApiResponse.open(
                serverErrConnector,
                (data) => data,
                {
                    reconnect: {
                        initialDelayMs: 10,
                        maxDelayMs: 10,
                        maxAttempts: 2,
                    },
                },
                { reconnect: true },
            );
            const serverErrStream = await serverErrRaw.value();
            const serverErrRejected = expect(
                collect(serverErrStream),
            ).rejects.toBeInstanceOf(SseProtocolError);
            await vi.advanceTimersByTimeAsync(30_000);
            await serverErrRejected;
            expect(serverErrCalls).toBe(3);
        } finally {
            vi.useRealTimers();
        }
    });

    it('fails closed on cursorless slow-consumer drops and recovers when a replay cursor exists', async () => {
        // 1. Live stream with no since/sinceId/lastEventId and no prior events -> fail closed.
        const cursorlessFetch = vi.fn(async () =>
            chunkedResponse([
                ': you are reading too slowly, dropped 10 messages\n\n',
            ]),
        );
        const cursorlessApi = new trading.EventsApi(
            new trading.Configuration({ fetchApi: cursorlessFetch }),
        );
        const cursorlessStream = await cursorlessApi.subscribeToActivitiesSSE(
            {},
            { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
        );
        await expect(collect(cursorlessStream)).rejects.toSatisfy(
            (err: unknown) =>
                err instanceof SseProtocolError &&
                /dropped 10 messages/.test(err.message),
        );
        await expect(cursorlessStream.closed).resolves.toMatchObject({
            reason: 'error',
            error: expect.any(SseProtocolError),
        });
        expect(cursorlessFetch).toHaveBeenCalledOnce();

        // 2. Empty `id:` reset clears the cursor -> subsequent slow-consumer drop must fail closed.
        const resetFetch = vi.fn(async () =>
            chunkedResponse([
                `id: 01J00000000000000000000001\ndata: ${validActivityPayload('01J00000000000000000000001')}\n\n` +
                    'id:\n\n' +
                    ': you are reading too slowly, dropped 3 messages\n\n',
            ]),
        );
        const resetApi = new trading.EventsApi(
            new trading.Configuration({ fetchApi: resetFetch }),
        );
        const resetStream = await resetApi.subscribeToActivitiesSSE(
            { sinceId: '01J00000000000000000000000' },
            { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
        );
        await expect(collect(resetStream)).rejects.toSatisfy(
            (err: unknown) =>
                err instanceof SseProtocolError &&
                /dropped 3 messages/.test(err.message),
        );
        expect(resetFetch).toHaveBeenCalledOnce();

        // 3. Initial `since` query cursor allows recovery even before the first event arrives.
        let sinceCalls = 0;
        const sinceFetch = vi.fn(async () => {
            sinceCalls += 1;
            if (sinceCalls === 1) {
                return chunkedResponse([
                    ': you are reading too slowly, dropped 4 messages\n\n',
                ]);
            }
            if (sinceCalls === 2) {
                return chunkedResponse([
                    `data: ${validActivityPayload('01J00000000000000000000011')}\n\n`,
                ]);
            }
            return new Response(null, { status: 204 });
        });
        const sinceApi = new trading.EventsApi(
            new trading.Configuration({ fetchApi: sinceFetch }),
        );
        const sinceStream = await sinceApi.subscribeToActivitiesSSE(
            { since: new Date('2026-01-01T00:00:00.000Z') },
            { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
        );
        const recovered = await collect(sinceStream);
        expect(recovered.map((e) => e.eventId)).toEqual([
            '01J00000000000000000000011',
        ]);
        expect(sinceFetch).toHaveBeenCalledTimes(3);
    });

    it('defaults idleTimeoutMs to 45000ms on generated Alpaca SSE operations and validates overrides', async () => {
        vi.useFakeTimers();
        try {
            let calls = 0;
            const stalledFetch = vi.fn(async () => {
                calls += 1;
                if (calls === 1) {
                    return new Response(
                        new ReadableStream<Uint8Array>({
                            start() {
                                // Never enqueues or closes (half-open TCP socket).
                            },
                        }),
                        { headers: { 'Content-Type': 'text/event-stream' } },
                    );
                }
                return new Response(null, { status: 204 });
            });

            const tradingApi = new trading.EventsApi(
                new trading.Configuration({ fetchApi: stalledFetch }),
            );
            const stream = await tradingApi.subscribeToActivitiesSSE(
                {},
                { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
            );
            const done = collect(stream);
            await vi.advanceTimersByTimeAsync(44_999);
            expect(stalledFetch).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1);
            await vi.advanceTimersByTimeAsync(1);
            await expect(done).resolves.toEqual([]);
            expect(stalledFetch).toHaveBeenCalledTimes(2);

            // idleTimeoutMs: 0 and Infinity both disable idle timeout cleanly without setTimeout overflow.
            for (const disabled of [0, Number.POSITIVE_INFINITY]) {
                let release!: () => void;
                const caApi = new marketData.CorporateActionsApi(
                    new marketData.Configuration({
                        fetchApi: async () =>
                            new Response(
                                new ReadableStream<Uint8Array>({
                                    start(controller) {
                                        release = () => controller.close();
                                    },
                                }),
                                {
                                    headers: {
                                        'Content-Type': 'text/event-stream',
                                    },
                                },
                            ),
                    }),
                );
                const disabledStream =
                    await caApi.subscribeToCorporateActionsEventsSSE(
                        {},
                        { reconnect: false, idleTimeoutMs: disabled },
                    );
                const disabledDone = collect(disabledStream);
                await vi.advanceTimersByTimeAsync(120_000);
                release();
                await expect(disabledDone).resolves.toEqual([]);
            }

            // Invalid idleTimeoutMs values throw RangeError synchronously on open.
            for (const invalid of [-1, Number.NaN, 0x80000000]) {
                await expect(
                    tradingApi.subscribeToActivitiesSSE(
                        {},
                        { idleTimeoutMs: invalid },
                    ),
                ).rejects.toBeInstanceOf(RangeError);
            }
        } finally {
            vi.useRealTimers();
        }
    });

    it('validates ActivityEventV2.details against (activity_type, activity_subtype) and maps all 45 NTA schemas', async () => {
        const baseEnvelope = {
            at: '2026-01-02T14:43:59Z',
            currency: 'USD',
            executed_at: '2026-01-02T14:43:59Z',
            ref_id: 'ref-1',
            settle_date: '2026-01-05',
            status: 'executed',
        };

        // Corrupted DIV/CDIV (boolean foreign, missing rate) must fail instead of falling back to FEEActivityV2.
        const corruptedCdiv = {
            ...baseEnvelope,
            activity_type: 'DIV',
            activity_subtype: 'CDIV',
            event_id: '01J00000000000000000000101',
            details: {
                system_date: '2026-01-02',
                foreign: false,
            },
        };
        // Corrupted FILL with stray system_date and missing TRD fields must fail instead of matching NTA.
        const corruptedFillWithSystemDate = {
            ...baseEnvelope,
            activity_type: 'FILL',
            event_id: '01J00000000000000000000102',
            details: {
                system_date: '2026-01-02',
                symbol: 'AAPL',
            },
        };
        // Valid DIV/SPD dispatches deterministically to DIVSPDActivityV2.
        const validSpd = {
            ...baseEnvelope,
            activity_type: 'DIV',
            activity_subtype: 'SPD',
            event_id: '01J00000000000000000000103',
            details: {
                system_date: '2026-01-02',
                position_date: '2026-01-02',
                cusip: '037833100',
                rate: '0.50',
                foreign: 'false',
                special: 'true',
                symbol: 'AAPL',
                cash_payout: '50',
                entitled_qty: '100',
            },
        };
        // Valid unmapped NTA type (CSD) remains forward-compatible with system_date.
        const validCsd = {
            ...baseEnvelope,
            activity_type: 'CSD',
            event_id: '01J00000000000000000000104',
            details: {
                system_date: '2026-01-02',
            },
        };

        const failures: SseDeserializationError[] = [];
        const api = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async () =>
                    chunkedResponse([
                        `data: ${JSON.stringify(corruptedCdiv)}\n\n` +
                            `data: ${JSON.stringify(corruptedFillWithSystemDate)}\n\n` +
                            `data: ${JSON.stringify(validSpd)}\n\n` +
                            `data: ${JSON.stringify(validCsd)}\n\n`,
                    ]),
            }),
        );
        const stream = await api.subscribeToActivitiesSSE(
            { untilId: '01J00000000000000000000104' },
            { onEventFailure: (err) => failures.push(err) },
        );
        const events = await collect(stream);
        expect(events.map((e) => e.eventId)).toEqual([
            '01J00000000000000000000103',
            '01J00000000000000000000104',
        ]);
        expect(failures.map((f) => f.eventId)).toEqual([
            '01J00000000000000000000101',
            '01J00000000000000000000102',
        ]);

        // instanceOfActivityEventV2 rejects mismatched envelope + details pairs.
        expect(
            trading.instanceOfActivityEventV2({
                activityType: 'FILL',
                at: new Date('2026-01-02T14:43:59Z'),
                currency: 'USD',
                eventId: 'evt-bad',
                executedAt: new Date('2026-01-02T14:43:59Z'),
                refId: 'ref-bad',
                settleDate: new Date('2026-01-05'),
                status: 'executed',
                details: { systemDate: new Date('2026-01-02') },
            }),
        ).toBe(false);

        // Verify every schema in pinned trading-api.json ActivityV2DetailNTA.oneOf is reachable.
        const spec = JSON.parse(
            readFileSync(
                resolve(process.cwd(), 'tooling/specs/trading-api.json'),
                'utf8',
            ),
        );
        const specVariants = new Set<string>(
            spec.components.schemas.ActivityV2DetailNTA.oneOf.map(
                (entry: { $ref: string }) =>
                    entry.$ref.replace('#/components/schemas/', ''),
            ),
        );
        const samplePairs: Array<[string, string | undefined]> = [
            ['ACATC', undefined],
            ['ACATS', undefined],
            ['CGD', 'LTCG'],
            ['CSW', undefined],
            ['DIV', 'CDIV'],
            ['DIV', 'SDIV'],
            ['DIV', 'SPD'],
            ['DIVNRA', undefined],
            ['DIVWH', undefined],
            ['FEE', undefined],
            ['FIMAT', undefined],
            ['FOPT', undefined],
            ['FXTRD', undefined],
            ['INT', 'FI'],
            ['JNLC', undefined],
            ['JNLS', undefined],
            ['MA', undefined],
            ['MEM', undefined],
            ['NC', undefined],
            ['OCT', undefined],
            ['OPASN', undefined],
            ['OPCA', 'DIV.CDIV'],
            ['OPCA', 'DIV.SDIV'],
            ['OPCA', 'CGD.LTCG'],
            ['OPCA', 'MA.CMA'],
            ['OPCA', 'NC.CNC'],
            ['OPCA', 'SPIN'],
            ['OPCA', 'SPLIT.FSPLIT'],
            ['OPCA', 'SPLIT.RSPLIT'],
            ['OPCA', 'SPLIT.USPLIT'],
            ['OPCSH', undefined],
            ['OPEXC', undefined],
            ['OPEXP', undefined],
            ['OPTRD', undefined],
            ['REO', undefined],
            ['REORG', 'WRM'],
            ['SPIN', undefined],
            ['SPLIT', 'FSPLIT'],
            ['SPLIT', 'RSPLIT'],
            ['SPLIT', 'USPLIT'],
            ['VOF', 'VDST'],
            ['VOF', 'VRGT'],
            ['VOF', 'VTND'],
            ['VOF', 'VEXH'],
            ['VOF', 'VWRT'],
        ];
        expect('resolveActivityEventV2DetailVariant' in trading).toBe(false);
        expect('resolveActivityEventV2DetailVariant' in marketData).toBe(false);
        expect('instanceOfActivityEventV2AllOfDetailsForVariant' in trading).toBe(
            false,
        );
        expect('ActivityEventV2AllOfDetailsFromJSONForVariant' in trading).toBe(
            false,
        );

        const resolvedVariants = new Set<string>();
        for (const [type, subtype] of samplePairs) {
            let caughtMessage = '';
            try {
                trading.ActivityEventV2FromJSON({
                    ...baseEnvelope,
                    activity_type: type,
                    ...(subtype !== undefined ? { activity_subtype: subtype } : {}),
                    event_id: '01J00000000000000000000999',
                    details: {},
                });
            } catch (err) {
                caughtMessage = err instanceof Error ? err.message : String(err);
            }
            const match =
                /^Invalid ActivityV2DetailNTA payload for variant "([^"]+)": invalid field "([^"]+)"$/.exec(
                    caughtMessage,
                );
            expect(match?.[1]).toBeDefined();
            expect(match?.[2]).toBe('system_date');
            if (match?.[1]) {
                resolvedVariants.add(match[1]);
            }
        }
        expect(resolvedVariants).toEqual(specVariants);
    });

    it('includes the offending field name in strict SSE TypeError causes', async () => {
        const activityCauses: string[] = [];
        const activityApi = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async () =>
                    chunkedResponse([
                        `id: a1\ndata: ${JSON.stringify({
                            activity_type: 'FILL',
                            at: 'not-a-timestamp',
                            currency: 'USD',
                            event_id: '01J00000000000000000000001',
                            executed_at: '2026-06-01T12:00:00Z',
                            ref_id: 'ref-1',
                            settle_date: '2026-06-02',
                            status: 'executed',
                            details: {
                                asset_id: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
                                cum_qty: '1',
                                execution_type: 'fill',
                                leaves_qty: '0',
                                order_id: 'ord-1',
                                order_status: 'filled',
                                side: 'buy',
                                symbol: 'AAPL',
                            },
                        })}\n\n`,
                        `id: a2\ndata: ${JSON.stringify({
                            activity_type: 'FILL',
                            at: '2026-06-01T12:00:00Z',
                            currency: 'USD',
                            event_id: '01J00000000000000000000002',
                            executed_at: '2026-06-01T12:00:00Z',
                            ref_id: 'ref-2',
                            settle_date: '2026-06-02',
                            status: 'executed',
                            details: {
                                asset_id: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
                                cum_qty: '1',
                                execution_type: 'unrecognized_exec_type',
                                leaves_qty: '0',
                                order_id: 'ord-2',
                                order_status: 'filled',
                                side: 'buy',
                                symbol: 'AAPL',
                            },
                        })}\n\n`,
                        `id: a3\ndata: ${JSON.stringify({
                            activity_type: 'DIV',
                            activity_subtype: 'CDIV',
                            at: '2026-06-01T12:00:00Z',
                            currency: 'USD',
                            event_id: '01J00000000000000000000003',
                            executed_at: '2026-06-01T12:00:00Z',
                            ref_id: 'ref-3',
                            settle_date: '2026-06-02',
                            status: 'executed',
                            details: {
                                system_date: '2026-06-01',
                                position_date: '2026-05-29',
                                cusip: '',
                                rate: '0.25',
                                symbol: 'AAPL',
                                cash_payout: '25.00',
                                entitled_qty: '100',
                                foreign: 'unexpected_enum',
                                special: 'false',
                            },
                        })}\n\n`,
                        `id: a4\ndata: ${JSON.stringify({
                            activity_type: 'FILL',
                            at: '2026-06-01T12:00:00Z',
                            asset: { id: 123, symbol: 'AAPL' },
                            currency: 'USD',
                            event_id: '01J00000000000000000000004',
                            executed_at: '2026-06-01T12:00:00Z',
                            ref_id: 'ref-4',
                            settle_date: '2026-06-02',
                            status: 'executed',
                            details: {
                                asset_id: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
                                cum_qty: '1',
                                execution_type: 'fill',
                                leaves_qty: '0',
                                order_id: 'ord-4',
                                order_status: 'filled',
                                side: 'buy',
                                symbol: 'AAPL',
                            },
                        })}\n\n`,
                    ]),
            }),
        );
        const activitySub = await activityApi.subscribeToActivitiesSSE(
            {},
            {
                reconnect: false,
                onEventFailure: (err) => {
                    activityCauses.push(
                        err.cause instanceof Error
                            ? err.cause.message
                            : String(err.cause),
                    );
                },
            },
        );
        await collect(activitySub);
        expect(activityCauses).toEqual([
            'Invalid ActivityEventV2 payload: invalid field "at"',
            'Invalid ActivityV2DetailTRD payload: invalid field "execution_type"',
            'Invalid ActivityV2DetailNTA payload for variant "CDIVActivityV2": invalid field "foreign"',
            'Invalid ActivityEventV2Asset payload: invalid field "id"',
        ]);

        const caCauses: string[] = [];
        const caApi = new marketData.CorporateActionsApi(
            new marketData.Configuration({
                fetchApi: async () =>
                    chunkedResponse([
                        `id: c1\ndata: ${JSON.stringify({
                            action: 'future_action',
                            at: '2026-06-01T12:00:00Z',
                            event_id: '01J00000000000000000000010',
                            event_type:
                                'capital_gains_distribution_corporateaction_event',
                            region: 'us',
                            ca: {
                                id: 'ca-1',
                                symbol: 'VFINX',
                                cusip: '922908108',
                                long_term_rate: '1.5',
                                process_date: '2026-06-10',
                                ex_date: '2026-06-05',
                            },
                        })}\n\n`,
                        `id: c2\ndata: ${JSON.stringify({
                            action: 'insert',
                            at: '2026-06-01T12:00:00Z',
                            event_id: '01J00000000000000000000011',
                            event_type: 'cash_dividend_corporateaction_event',
                            region: 'us',
                            ca: {
                                id: 'ca-2',
                                symbol: 'AAPL',
                                cusip: '037833100',
                                rate: '0.25',
                                special: false,
                                foreign: false,
                                billable: false,
                                sub_type: 'future_sub_type',
                                process_date: '2026-06-10',
                                ex_date: '2026-06-05',
                            },
                        })}\n\n`,
                    ]),
            }),
        );
        const caSub = await caApi.subscribeToCorporateActionsEventsSSE(
            {},
            {
                reconnect: false,
                onEventFailure: (err) => {
                    caCauses.push(
                        err.cause instanceof Error
                            ? err.cause.message
                            : String(err.cause),
                    );
                },
            },
        );
        await collect(caSub);
        expect(caCauses).toEqual([
            'Invalid CorporateActionEvent payload for discriminator "capital_gains_distribution_corporateaction_event": invalid field "action"',
            'Invalid CorporateActionEvent payload for discriminator "cash_dividend_corporateaction_event": Invalid CaEventCashDividend payload: invalid field "sub_type"',
        ]);
    });

    it('enforces Last-Event-ID precedence, ByteString validation, whitespace normalization, and Trading lastEventId parity', async () => {
        const seenHeaders: Array<string | null> = [];
        const seenSince: Array<string | null> = [];
        const api = new trading.EventsApi(
            new trading.Configuration({
                headers: { 'Last-Event-ID': 'from-config' },
                fetchApi: async (url, init) => {
                    seenHeaders.push(
                        new Headers(init?.headers).get('Last-Event-ID'),
                    );
                    seenSince.push(new URL(String(url)).searchParams.get('since'));
                    return new Response(null, { status: 204 });
                },
            }),
        );

        // requestInit.headers > options.headers > request.lastEventId > configuration.headers
        const s1 = await api.subscribeToActivitiesSSE(
            { lastEventId: 'from-param' },
            {
                headers: { 'Last-Event-ID': 'from-options' },
                requestInit: { headers: { 'Last-Event-ID': '  from-init  ' } },
                reconnect: false,
            },
        );
        await collect(s1);
        expect(seenHeaders[0]).toBe('from-init');

        // options.headers > request.lastEventId
        const s2 = await api.subscribeToActivitiesSSE(
            { lastEventId: 'from-param' },
            {
                headers: { 'Last-Event-ID': 'from-options' },
                reconnect: false,
            },
        );
        await collect(s2);
        expect(seenHeaders[1]).toBe('from-options');

        // request.lastEventId > configuration.headers
        const s3 = await api.subscribeToActivitiesSSE(
            { lastEventId: '  from-param  ' },
            { reconnect: false },
        );
        await collect(s3);
        expect(seenHeaders[2]).toBe('from-param');

        // Whitespace-only override clears Last-Event-ID and does NOT strip since.
        const since = new Date('2026-01-01T00:00:00.000Z');
        const s4 = await api.subscribeToActivitiesSSE(
            { since, lastEventId: 'from-param' },
            {
                headers: { 'Last-Event-ID': '   ' },
                reconnect: false,
            },
        );
        await collect(s4);
        expect(seenHeaders[3]).toBeNull();
        expect(seenSince[3]).toBe(since.toISOString());

        // HTAB (\t) is valid HTTP OWS and normalizes identically via lastEventId and headers.
        const s5 = await api.subscribeToActivitiesSSE(
            { lastEventId: '\tfrom-tab-param\t' },
            { reconnect: false },
        );
        await collect(s5);
        expect(seenHeaders[4]).toBe('from-tab-param');

        // Non-HTTP Unicode whitespace (NBSP 0xA0) is preserved consistently on subscription and wire.
        const s6 = await api.subscribeToActivitiesSSE(
            { lastEventId: '\u00A0' },
            { reconnect: false },
        );
        expect(s6.lastEventId).toBe('\u00A0');
        await collect(s6);
        expect(seenHeaders[5]).toBe('\u00A0');

        // Linear-time HTTP whitespace trimming on long inputs (guards against polynomial ReDoS).
        const startMs = performance.now();
        const s7 = await api.subscribeToActivitiesSSE(
            { lastEventId: `${' '.repeat(50_000)}cursor-tail` },
            { reconnect: false },
        );
        const elapsedMs = performance.now() - startMs;
        expect(s7.lastEventId).toBe('cursor-tail');
        expect(elapsedMs).toBeLessThan(100);
        await collect(s7);
        expect(seenHeaders[6]).toBe('cursor-tail');

        // CTL or non-ByteString Last-Event-ID throws TypeError before fetch.
        for (const badId of ['bad\nid', 'bad\rid', 'bad\u0000id', 'emoji🚀']) {
            await expect(
                api.subscribeToActivitiesSSE(
                    { lastEventId: badId },
                    { reconnect: false },
                ),
            ).rejects.toBeInstanceOf(TypeError);
        }

        // Malformed wire id: (e.g. non-ByteString) is ignored without poisoning reconnects.
        const wireSeen: Array<string | null> = [];
        let wireCall = 0;
        const wireRaw = await SSEApiResponse.open(
            async (lastEventId) => {
                wireSeen.push(lastEventId ?? null);
                wireCall += 1;
                if (wireCall === 1) {
                    return {
                        response: chunkedResponse([
                            'id: valid-1\ndata: a\n\n' +
                                'id: emoji🚀\ndata: b\n\n',
                        ]),
                        url: 'https://stream.example.test/events',
                    };
                }
                return {
                    response: new Response(null, { status: 204 }),
                    url: 'https://stream.example.test/events',
                };
            },
            (data) => data,
            { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
            { reconnect: true },
        );
        await expect(collect(await wireRaw.value())).resolves.toEqual([
            'a',
            'b',
        ]);
        expect(wireSeen).toEqual([null, 'valid-1']);
    });

    it('escalates backoff on consecutive reconnect failures even after retry: 0', async () => {
        const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5);
        const delays: number[] = [];
        let calls = 0;
        try {
            const raw = await SSEApiResponse.open(
                async () => {
                    calls += 1;
                    if (calls === 1) {
                        return {
                            response: chunkedResponse(['retry: 0\n\n']),
                            url: 'https://stream.example.test/events',
                        };
                    }
                    if (calls <= 4) {
                        throw new FetchError(
                            new TypeError('connection refused'),
                            'connection refused',
                        );
                    }
                    return {
                        response: new Response(null, { status: 204 }),
                        url: 'https://stream.example.test/events',
                    };
                },
                (data) => data,
                {
                    reconnect: {
                        initialDelayMs: 100,
                        maxDelayMs: 1_000,
                        maxAttempts: 4,
                    },
                    onReconnect: (event) => delays.push(event.delayMs),
                },
                { reconnect: true },
            );
            await expect(collect(await raw.value())).resolves.toEqual([]);
            // Attempt 1 honors exact server retry: 0; attempts 2+ escalate from floor (100, 200, 400).
            expect(delays).toEqual([0, 100, 200, 400]);
        } finally {
            randomSpy.mockRestore();
        }
    });

    it('clamps in-flight connect() attempts to remaining maxElapsedMs budget', async () => {
        vi.useFakeTimers();
        try {
            // Initial connect retry loop: attempt 1 fails fast, attempt 2 hangs -> clamped at 200ms.
            let initCalls = 0;
            const initConnector = vi.fn(async (_lastId, signal) => {
                initCalls += 1;
                if (initCalls === 1) {
                    throw new FetchError(
                        new TypeError('temporary dns failure'),
                        'temporary dns failure',
                    );
                }
                return await new Promise<never>((_resolve, reject) => {
                    signal.addEventListener(
                        'abort',
                        () => reject(signal.reason),
                        { once: true },
                    );
                });
            });
            const initOpening = SSEApiResponse.open(
                initConnector,
                (data) => data,
                {
                    reconnect: {
                        initialDelayMs: 50,
                        maxDelayMs: 50,
                        maxElapsedMs: 200,
                    },
                },
                { reconnect: true },
            );
            const initRejected = expect(initOpening).rejects.toSatisfy(
                (err: unknown) =>
                    err instanceof FetchError &&
                    err.cause instanceof DOMException &&
                    err.cause.name === 'TimeoutError',
            );
            await vi.advanceTimersByTimeAsync(250);
            await initRejected;
            expect(initConnector).toHaveBeenCalledTimes(2);

            // Mid-stream reconnect loop: initial open succeeds then closes, reconnect hangs -> clamped at 200ms.
            let reconCalls = 0;
            const reconConnector = vi.fn(async (_lastId, signal) => {
                reconCalls += 1;
                if (reconCalls === 1) {
                    return {
                        response: chunkedResponse([]),
                        url: 'https://stream.example.test/events',
                    };
                }
                return await new Promise<never>((_resolve, reject) => {
                    signal.addEventListener(
                        'abort',
                        () => reject(signal.reason),
                        { once: true },
                    );
                });
            });
            const reconRaw = await SSEApiResponse.open(
                reconConnector,
                (data) => data,
                {
                    reconnect: {
                        initialDelayMs: 50,
                        maxDelayMs: 50,
                        maxElapsedMs: 200,
                    },
                },
                { reconnect: true },
            );
            const reconStream = await reconRaw.value();
            const reconRejected = expect(
                collect(reconStream),
            ).rejects.toSatisfy(
                (err: unknown) =>
                    err instanceof FetchError &&
                    err.cause instanceof DOMException &&
                    err.cause.name === 'TimeoutError',
            );
            await vi.advanceTimersByTimeAsync(250);
            await reconRejected;
            expect(reconConnector).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('validates maxDurationMs and reconnect bounds, wraps terminal idle timeouts in FetchError, and cleans up idle timers on close()', async () => {
        vi.useFakeTimers();
        try {
            const api = new trading.EventsApi(
                new trading.Configuration({
                    fetchApi: async () => new Response(null, { status: 204 }),
                }),
            );

            for (const invalid of [-1, Number.NaN, 0x80000000]) {
                await expect(
                    api.subscribeToActivitiesSSE(
                        {},
                        { maxDurationMs: invalid },
                    ),
                ).rejects.toBeInstanceOf(RangeError);
            }

            for (const badReconnect of [
                { maxAttempts: -1 },
                { maxAttempts: 1.5 },
                { maxAttempts: Number.NaN },
                { maxInitialAttempts: -1 },
                { maxElapsedMs: -1 },
                { maxElapsedMs: Number.NaN },
                { maxDelayMs: -1 },
                { maxDelayMs: Number.NaN },
                { initialDelayMs: -1 },
                { initialDelayMs: Number.NaN },
                { initialDelayMs: Number.POSITIVE_INFINITY },
                { initialDelayMs: 0x80000000 },
            ]) {
                await expect(
                    api.subscribeToActivitiesSSE(
                        {},
                        { reconnect: badReconnect },
                    ),
                ).rejects.toBeInstanceOf(RangeError);
            }

            // maxDurationMs: 0 and Infinity both disable duration timer without 1ms setTimeout overflow.
            for (const disabled of [0, Number.POSITIVE_INFINITY]) {
                let release!: () => void;
                const longApi = new trading.EventsApi(
                    new trading.Configuration({
                        fetchApi: async () =>
                            new Response(
                                new ReadableStream<Uint8Array>({
                                    start(controller) {
                                        release = () => controller.close();
                                    },
                                }),
                                {
                                    headers: {
                                        'Content-Type': 'text/event-stream',
                                    },
                                },
                            ),
                    }),
                );
                const sub = await longApi.subscribeToActivitiesSSE(
                    {},
                    {
                        reconnect: false,
                        idleTimeoutMs: 0,
                        maxDurationMs: disabled,
                    },
                );
                const done = collect(sub);
                await vi.advanceTimersByTimeAsync(120_000);
                release();
                await expect(done).resolves.toEqual([]);
            }

            // Terminal idle timeout rejects with FetchError wrapping a TimeoutError DOMException.
            const idleApi = new trading.EventsApi(
                new trading.Configuration({
                    fetchApi: async () =>
                        new Response(
                            new ReadableStream<Uint8Array>({
                                start() {
                                    // Never emits bytes.
                                },
                            }),
                            { headers: { 'Content-Type': 'text/event-stream' } },
                        ),
                }),
            );
            const idleSub = await idleApi.subscribeToActivitiesSSE(
                {
                    since: new Date('2026-01-01T00:00:00Z'),
                    until: new Date('2026-01-02T00:00:00Z'),
                },
                { idleTimeoutMs: 50 },
            );
            const idleRejected = expect(collect(idleSub)).rejects.toSatisfy(
                (err: unknown) =>
                    err instanceof FetchError &&
                    err.cause instanceof DOMException &&
                    err.cause.name === 'TimeoutError',
            );
            await vi.advanceTimersByTimeAsync(50);
            await idleRejected;

            // close() immediately clears the idle timer even while a custom stream's cancel() is still pending.
            let resolveCancel!: () => void;
            const delayedCancelStream = {
                getReader() {
                    return {
                        read: () => new Promise<ReadableStreamReadResult<Uint8Array>>(() => {}),
                        cancel: () =>
                            new Promise<void>((resolve) => {
                                resolveCancel = resolve;
                            }),
                        releaseLock() {},
                    };
                },
            } as unknown as ReadableStream<Uint8Array>;
            const customRaw = await SSEApiResponse.open(
                async () => ({
                    response: {
                        body: delayedCancelStream,
                        status: 200,
                        headers: new Headers({
                            'Content-Type': 'text/event-stream',
                        }),
                    } as unknown as Response,
                    url: 'https://stream.example.test/events',
                }),
                (data) => data,
                { reconnect: false, idleTimeoutMs: 45_000 },
                {},
            );
            const customSub = await customRaw.value();
            const iter = customSub[Symbol.asyncIterator]();
            const pendingNext = iter.next();
            expect(vi.getTimerCount()).toBe(1);
            customSub.close();
            expect(vi.getTimerCount()).toBe(0);
            resolveCancel();
            await expect(pendingNext).resolves.toEqual({
                value: undefined,
                done: true,
            });
        } finally {
            vi.useRealTimers();
        }
    });

    it('separates active initial query cursors from explicit empty Last-Event-ID and wire id: resets', async () => {
        const since = new Date('2026-01-01T00:00:00.000Z');

        // 1) Explicit empty Last-Event-ID header override suppressing global header still preserves since for pre-event slow-consumer drop recovery.
        const seenDropUrls: string[] = [];
        const seenDropHeaders: Array<string | null> = [];
        let dropCall = 0;
        const dropApi = new trading.EventsApi(
            new trading.Configuration({
                headers: { 'Last-Event-ID': 'stale-global-id' },
                fetchApi: async (url, init) => {
                    seenDropUrls.push(String(url));
                    seenDropHeaders.push(
                        new Headers(init?.headers).get('Last-Event-ID'),
                    );
                    dropCall += 1;
                    if (dropCall === 1) {
                        return chunkedResponse([
                            ': you are reading too slowly, dropped 4 messages\n\n',
                        ]);
                    }
                    return new Response(null, { status: 204 });
                },
            }),
        );
        const dropSub = await dropApi.subscribeToActivitiesSSE(
            { since },
            {
                headers: { 'Last-Event-ID': '' },
                reconnect: { initialDelayMs: 0, maxDelayMs: 0 },
            },
        );
        await expect(collect(dropSub)).resolves.toEqual([]);
        expect(seenDropHeaders).toEqual([null, null]);
        expect(
            seenDropUrls.map((u) => new URL(u).searchParams.get('since')),
        ).toEqual([since.toISOString(), since.toISOString()]);

        // 2) Wire `id:` reset after `{ since }` strips `since` on subsequent reconnects and fails closed on cursorless slow-consumer drops.
        const seenResetUrls: string[] = [];
        const seenResetHeaders: Array<string | null> = [];
        let resetCall = 0;
        const resetApi = new trading.EventsApi(
            new trading.Configuration({
                fetchApi: async (url, init) => {
                    seenResetUrls.push(String(url));
                    seenResetHeaders.push(
                        new Headers(init?.headers).get('Last-Event-ID'),
                    );
                    resetCall += 1;
                    if (resetCall === 1) {
                        return chunkedResponse(['id:\n\n']);
                    }
                    if (resetCall === 2) {
                        return chunkedResponse([
                            ': you are reading too slowly, dropped 2 messages\n\n',
                        ]);
                    }
                    return new Response(null, { status: 204 });
                },
            }),
        );
        const resetSub = await resetApi.subscribeToActivitiesSSE(
            { since },
            { reconnect: { initialDelayMs: 0, maxDelayMs: 0 } },
        );
        await expect(collect(resetSub)).rejects.toBeInstanceOf(
            SseProtocolError,
        );
        expect(seenResetHeaders).toEqual([null, null]);
        expect(
            seenResetUrls.map((u) => new URL(u).searchParams.get('since')),
        ).toEqual([since.toISOString(), null]);
    });
});

describe('ergonomic SSE facade', () => {
    it('forwards trading activity filters and SSE options to the generated operation', async () => {
        let seenUrl = '';
        let seenInit: RequestInit | undefined;
        const alpaca = new Alpaca({
            keyId: 'AKTEST',
            secret: 'sekret',
            fetchApi: async (url, init) => {
                seenUrl = String(url);
                seenInit = init;
                return chunkedResponse([]);
            },
        });
        const since = new Date('2026-01-02T03:04:05.000Z');

        const stream = await alpaca.trading.subscribeActivities(
            { since },
            {
                headers: { 'X-Correlation-ID': 'correlation-1' },
                reconnect: false,
            },
        );

        const url = new URL(seenUrl);
        expect(url.pathname).toBe('/v2beta1/events/activities');
        expect(url.searchParams.get('since')).toBe(since.toISOString());
        const headers = new Headers(seenInit?.headers);
        expect(headers.get('X-Correlation-ID')).toBe('correlation-1');
        expect(headers.get('APCA-API-KEY-ID')).toBe('AKTEST');
        expect(headers.get('APCA-API-SECRET-KEY')).toBe('sekret');
        stream.close();
    });

    it('forwards corporate-action filters and inherits sandbox host selection', async () => {
        let seenUrl = '';
        const alpaca = new Alpaca({
            keyId: 'AKTEST',
            secret: 'sekret',
            sandbox: true,
            fetchApi: async (url) => {
                seenUrl = String(url);
                return chunkedResponse([]);
            },
        });

        const stream = await alpaca.marketData.subscribeCorporateActions(
            {
                region: 'us',
                type: ['cash_dividend_corporateaction_event'],
            },
            { reconnect: false },
        );

        const url = new URL(seenUrl);
        expect(url.origin).toBe('https://stream.data.sandbox.alpaca.markets');
        expect(url.pathname).toBe('/v1beta1/events/corporate-actions');
        expect(url.searchParams.get('region')).toBe('us');
        expect(url.searchParams.get('type')).toBe(
            'cash_dividend_corporateaction_event',
        );
        stream.close();
    });
});
