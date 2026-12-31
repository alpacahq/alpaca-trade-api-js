import { afterEach, describe, expect, it, vi } from 'vitest';
import { decode as mpDecode, encode as mpEncode } from '@msgpack/msgpack';

import * as streaming from '../src/streaming';

const CREDS = { keyId: 'AKTEST', secret: 'sekret' };

/** Minimal fake satisfying WebSocketLike, with event injection + sent capture. */
class FakeSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 3;

    sent: Array<string | Uint8Array> = [];
    listeners: Record<string, Array<(...args: any[]) => void>> = {};
    pings = 0;
    terminated = false;
    closed = false;
    readyState = FakeSocket.CONNECTING;
    deferClose = false;
    throwOnPing = false;
    private closePending = false;

    on(event: string, cb: (...args: any[]) => void): this {
        (this.listeners[event] ??= []).push(cb);
        return this;
    }
    emitEvent(event: string, ...args: any[]): void {
        if (event === 'open') this.readyState = FakeSocket.OPEN;
        if (event === 'close') this.readyState = FakeSocket.CLOSED;
        (this.listeners[event] ?? []).forEach((cb) => cb(...args));
    }
    send(data: string | Uint8Array): void {
        this.sent.push(data);
    }
    close(): void {
        this.closed = true;
        if (this.deferClose) {
            this.closePending = true;
            return;
        }
        this.emitEvent('close');
    }
    flushClose(): void {
        if (!this.closePending) return;
        this.closePending = false;
        this.emitEvent('close');
    }
    terminate(): void {
        this.terminated = true;
        this.readyState = FakeSocket.CLOSED;
    }
    ping(): void {
        if (this.readyState !== FakeSocket.OPEN || this.throwOnPing) {
            throw new Error('ping unavailable');
        }
        this.pings++;
    }
}

function sentMsgpack(sock: FakeSocket): any[] {
    return sock.sent.map((d) => mpDecode(d as Uint8Array) as any);
}
function sentJson(sock: FakeSocket): any[] {
    return sock.sent.map((d) => JSON.parse(d as string));
}
function findFrame(frames: any[], action: string): any {
    return frames.find((f) => f.action === action);
}

/** Drive a market-data socket to the authenticated state. */
function authenticateMd(sock: FakeSocket): void {
    sock.emitEvent('open');
    sock.emitEvent('message', mpEncode([{ T: 'success', msg: 'connected' }]));
    sock.emitEvent('message', mpEncode([{ T: 'success', msg: 'authenticated' }]));
}

/** Drive a trading socket to the authorized state. */
function authorizeTrading(sock: FakeSocket): void {
    sock.emitEvent('open');
    sock.emitEvent('message', JSON.stringify({ stream: 'authorization', data: { status: 'authorized' } }));
}

/** A wsFactory that records every socket it hands out. */
function trackingFactory(sockets: FakeSocket[]): () => FakeSocket {
    return () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
    };
}

afterEach(() => {
    vi.useRealTimers();
});

describe('StockDataStream (market data)', () => {
    it('sends a msgpack auth frame on open', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            feed: 'iex',
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        stream.connect();
        sock.emitEvent('open');

        const auth = findFrame(sentMsgpack(sock), 'auth');
        expect(auth).toEqual({ action: 'auth', key: 'AKTEST', secret: 'sekret' });
    });

    it('builds the data URL from the feed', () => {
        let seenUrl = '';
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            feed: 'sip',
            pingIntervalMs: 0,
            wsFactory: (url) => {
                seenUrl = url;
                return new FakeSocket();
            },
        });
        stream.connect();
        expect(seenUrl).toBe('wss://stream.data.alpaca.markets/v2/sip');
    });

    it('subscribes for queued symbols once authenticated', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        stream.subscribeForBars(['AAPL', 'MSFT']);
        stream.connect();
        authenticateMd(sock);

        const sub = findFrame(sentMsgpack(sock), 'subscribe');
        expect(sub.bars).toEqual(['AAPL', 'MSFT']);
    });

    it('sends an incremental subscribe after authentication', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        stream.connect();
        authenticateMd(sock);
        stream.subscribeForQuotes(['TSLA']);

        const subs = sentMsgpack(sock).filter((f) => f.action === 'subscribe');
        expect(subs.at(-1)).toEqual({ action: 'subscribe', quotes: ['TSLA'] });
    });

    it('maps and emits typed trade/quote/bar events', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        const trades: streaming.StreamTrade[] = [];
        const bars: streaming.StreamBar[] = [];
        stream.onTrade((t) => trades.push(t));
        stream.onBar((b) => bars.push(b));
        stream.connect();
        authenticateMd(sock);

        const ts = new Date('2026-01-02T15:04:05Z');
        sock.emitEvent(
            'message',
            mpEncode([
                { T: 't', S: 'AAPL', i: 42, x: 'V', p: 187.25, s: 100, t: ts, c: ['@'], z: 'C' },
                { T: 'b', S: 'AAPL', o: 1, h: 2, l: 0.5, c: 1.5, v: 1000, t: ts, vw: 1.4, n: 10 },
            ]),
        );

        expect(trades).toHaveLength(1);
        expect(trades[0]).toMatchObject({ symbol: 'AAPL', id: 42, price: 187.25, size: 100, tape: 'C' });
        expect(trades[0].timestamp).toBeInstanceOf(Date);
        // The msgpack timestamp extension is decoded with full precision and
        // surfaced losslessly as an RFC-3339 nanosecond string.
        expect(trades[0].timestampRaw).toBe('2026-01-02T15:04:05.000000000Z');
        expect(bars[0]).toMatchObject({ symbol: 'AAPL', open: 1, high: 2, low: 0.5, close: 1.5, volume: 1000, vwap: 1.4, tradeCount: 10 });
        expect(bars[0].timestampRaw).toBe('2026-01-02T15:04:05.000000000Z');
    });

    it('preserves 64-bit trade ids losslessly and never leaks bigint into numeric fields', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        const trades: streaming.StreamTrade[] = [];
        const bars: streaming.StreamBar[] = [];
        stream.onTrade((t) => trades.push(t));
        stream.onBar((b) => bars.push(b));
        stream.connect();
        authenticateMd(sock);

        const ts = new Date('2026-01-02T15:04:05Z');
        // Encode the id and a large volume as genuine 64-bit ints (via bigint),
        // as Alpaca's server would for values beyond 32-bit.
        const bigId = 9223372036854775807n; // 2^63 - 1, well beyond 2^53
        sock.emitEvent(
            'message',
            mpEncode(
                [
                    { T: 't', S: 'AAPL', i: bigId, x: 'V', p: 187.25, s: 100, t: ts, c: ['@'], z: 'C' },
                    { T: 'b', S: 'AAPL', o: 1, h: 2, l: 0.5, c: 1.5, v: 9_007_199_254_740_992n, t: ts },
                ],
                { useBigInt64: true },
            ),
        );

        // The exact id survives as a string; the numeric `id` is best-effort.
        expect(trades[0].idRaw).toBe('9223372036854775807');
        expect(typeof trades[0].id).toBe('number');
        // Coercion keeps every canonical numeric field a plain number.
        expect(typeof trades[0].size).toBe('number');
        expect(typeof bars[0].volume).toBe('number');
        expect(bars[0].volume).toBe(9_007_199_254_740_992);
    });

    it('surfaces the crypto taker side (tks) as takerSide, absent on equities trades', () => {
        const sock = new FakeSocket();
        const stream = new streaming.CryptoDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        const trades: streaming.StreamTrade[] = [];
        stream.onTrade((t) => trades.push(t));
        stream.connect();
        authenticateMd(sock);

        const ts = new Date('2026-01-02T15:04:05Z');
        sock.emitEvent(
            'message',
            mpEncode([
                // Crypto trade wire shape per the real-time crypto docs: tks present.
                { T: 't', S: 'AVAX/USD', i: 42, p: 47.299, s: 29.205707815, t: ts, tks: 'S' },
                // Equities-shaped trade: no tks on the wire -> no takerSide mapped.
                { T: 't', S: 'BTC/USD', i: 43, x: 'V', p: 187.25, s: 100, t: ts, c: ['@'], z: 'C' },
                // Unknown taker side is preserved rather than treated as a buy or sell.
                { T: 't', S: 'ETH/USD', i: 44, p: 1, s: 1, t: ts, tks: '-' },
            ]),
        );

        expect(trades).toHaveLength(3);
        expect(trades[0].takerSide).toBe('S');
        expect(trades[1].takerSide).toBeUndefined();
        expect(trades[2].takerSide).toBe('-');
    });

    it('maps numeric error codes to messages', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        const errors: string[] = [];
        stream.onError((e) => errors.push(e));
        stream.connect();
        sock.emitEvent('open');
        sock.emitEvent('message', mpEncode([{ T: 'error', code: 402, msg: 'auth failed' }]));

        expect(errors).toContain('auth failed');
    });

    it('re-subscribes with full state after a reconnect', () => {
        vi.useFakeTimers();
        const sockets: FakeSocket[] = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            backoff: false,
            reconnectJitter: 0,
            wsFactory: () => {
                const s = new FakeSocket();
                sockets.push(s);
                return s;
            },
        });
        stream.subscribeForTrades(['AAPL']);
        stream.connect();
        authenticateMd(sockets[0]);

        // Drop the connection; reconnect is scheduled at the initial 1s delay.
        sockets[0].emitEvent('close');
        vi.advanceTimersByTime(1000);
        expect(sockets).toHaveLength(2);

        authenticateMd(sockets[1]);
        const sub = findFrame(sentMsgpack(sockets[1]), 'subscribe');
        expect(sub.trades).toEqual(['AAPL']);
    });

    it('terminates a socket whose handshake is never answered and reconnects', () => {
        vi.useFakeTimers();
        const sockets: FakeSocket[] = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            backoff: false,
            reconnectJitter: 0,
            wsFactory: () => {
                const s = new FakeSocket();
                sockets.push(s);
                return s;
            },
        });
        stream.connect();

        vi.advanceTimersByTime(29_999);
        expect(sockets[0].terminated).toBe(false);
        vi.advanceTimersByTime(1);
        expect(sockets[0].terminated).toBe(true);

        sockets[0].emitEvent('close');
        vi.advanceTimersByTime(1000);
        expect(sockets).toHaveLength(2);

        // The replacement stalls too: every attempt has its own deadline.
        vi.advanceTimersByTime(30_000);
        expect(sockets[1].terminated).toBe(true);
        sockets[1].emitEvent('close');
        vi.advanceTimersByTime(1000);
        expect(sockets).toHaveLength(3);

        // The third one answers, so its handshake deadline no longer applies.
        authenticateMd(sockets[2]);
        vi.advanceTimersByTime(60_000);
        expect(sockets[2].terminated).toBe(false);
        stream.disconnect();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('drops the handshake deadline on disconnect', () => {
        vi.useFakeTimers();
        const sock = new FakeSocket();
        sock.deferClose = true;
        const stream = new streaming.StockDataStream({ credentials: CREDS, wsFactory: () => sock });
        stream.connect();
        stream.disconnect();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('pings on an interval and terminates when no pong arrives', () => {
        vi.useFakeTimers();
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 10_000,
            pongWaitMs: 5_000,
            reconnect: false,
            wsFactory: () => sock,
        });
        stream.connect();
        sock.emitEvent('open');

        vi.advanceTimersByTime(10_000);
        expect(sock.pings).toBe(1);

        // Pong never arrives -> socket terminated.
        vi.advanceTimersByTime(5_000);
        expect(sock.terminated).toBe(true);
    });

    it('clears the pong timeout when a pong is received', () => {
        vi.useFakeTimers();
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 10_000,
            pongWaitMs: 5_000,
            reconnect: false,
            wsFactory: () => sock,
        });
        stream.connect();
        sock.emitEvent('open');
        vi.advanceTimersByTime(10_000);
        sock.emitEvent('pong');
        vi.advanceTimersByTime(5_000);
        expect(sock.terminated).toBe(false);
    });
});

describe('CryptoDataStream / NewsStream URLs', () => {
    it('derives crypto and news endpoints', () => {
        const urls: string[] = [];
        const factory = (url: string) => {
            urls.push(url);
            return new FakeSocket();
        };
        new streaming.CryptoDataStream({ credentials: CREDS, pingIntervalMs: 0, wsFactory: factory }).connect();
        new streaming.NewsStream({ credentials: CREDS, pingIntervalMs: 0, wsFactory: factory }).connect();
        expect(urls[0]).toBe('wss://stream.data.alpaca.markets/v1beta3/crypto/us');
        expect(urls[1]).toBe('wss://stream.data.alpaca.markets/v1beta1/news');
    });

    it('uses the market-data sandbox host for stock when sandbox is set', () => {
        const urls: string[] = [];
        const factory = (url: string) => {
            urls.push(url);
            return new FakeSocket();
        };
        expect(streaming.MARKET_DATA_STREAM_SANDBOX_HOST).toBe('wss://stream.data.sandbox.alpaca.markets');
        new streaming.StockDataStream({ credentials: CREDS, feed: 'iex', sandbox: true, pingIntervalMs: 0, wsFactory: factory }).connect();
        expect(urls[0]).toBe('wss://stream.data.sandbox.alpaca.markets/v2/iex');
    });

    it('rejects sandbox for production-only crypto and news streams', () => {
        expect(() => new streaming.CryptoDataStream({ credentials: CREDS, sandbox: true })).toThrow(/sandbox/i);
        expect(() => new streaming.NewsStream({ credentials: CREDS, sandbox: true })).toThrow(/sandbox/i);
    });

    it('honors an explicit url override on every market-data stream (bypassing the sandbox guard)', () => {
        const urls: string[] = [];
        const factory = (url: string) => {
            urls.push(url);
            return new FakeSocket();
        };
        const url = 'wss://proxy.internal/data';
        new streaming.StockDataStream({ credentials: CREDS, url, pingIntervalMs: 0, wsFactory: factory }).connect();
        new streaming.CryptoDataStream({ credentials: CREDS, url, sandbox: true, pingIntervalMs: 0, wsFactory: factory }).connect();
        new streaming.NewsStream({ credentials: CREDS, url, sandbox: true, pingIntervalMs: 0, wsFactory: factory }).connect();
        expect(urls).toEqual([url, url, url]);
    });
});

describe('TradingStream (order updates)', () => {
    it('sends a JSON authenticate frame then listens for trade_updates', () => {
        const sock = new FakeSocket();
        const stream = new streaming.TradingStream({
            credentials: CREDS,
            paper: true,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        stream.subscribeTradeUpdates();
        stream.connect();
        sock.emitEvent('open');

        const auth = findFrame(sentJson(sock), 'authenticate');
        expect(auth).toEqual({ action: 'authenticate', data: { key_id: 'AKTEST', secret_key: 'sekret' } });

        sock.emitEvent('message', JSON.stringify({ stream: 'authorization', data: { status: 'authorized' } }));
        const listen = findFrame(sentJson(sock), 'listen');
        expect(listen).toEqual({ action: 'listen', data: { streams: ['trade_updates'] } });
    });

    it('uses the live endpoint when paper is false', () => {
        let seenUrl = '';
        new streaming.TradingStream({
            credentials: CREDS,
            paper: false,
            pingIntervalMs: 0,
            wsFactory: (url) => {
                seenUrl = url;
                return new FakeSocket();
            },
        }).connect();
        expect(seenUrl).toBe('wss://api.alpaca.markets/stream');
    });

    it('maps trade_updates payloads', () => {
        const sock = new FakeSocket();
        const stream = new streaming.TradingStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        const updates: streaming.TradeUpdate[] = [];
        stream.onTradeUpdate((u) => updates.push(u));
        stream.subscribeTradeUpdates();
        stream.connect();
        sock.emitEvent('open');
        sock.emitEvent('message', JSON.stringify({ stream: 'authorization', data: { status: 'authorized' } }));
        sock.emitEvent(
            'message',
            JSON.stringify({
                stream: 'trade_updates',
                data: { event: 'fill', price: '187.25', qty: '10', order: { symbol: 'AAPL' } },
            }),
        );

        expect(updates).toHaveLength(1);
        expect(updates[0]).toMatchObject({ event: 'fill', price: '187.25', qty: '10' });
        expect(updates[0].order.symbol).toBe('AAPL');
    });

    it('errors and disconnects on failed authorization', () => {
        const sock = new FakeSocket();
        const stream = new streaming.TradingStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            reconnect: false,
            wsFactory: () => sock,
        });
        const errors: string[] = [];
        stream.onError((e) => errors.push(e));
        stream.connect();
        sock.emitEvent('open');
        sock.emitEvent('message', JSON.stringify({ stream: 'authorization', data: { status: 'unauthorized' } }));

        expect(errors).toContain('auth failed');
        expect(sock.closed).toBe(true);
    });
});

describe('credential validation', () => {
    it('throws when credentials are incomplete', () => {
        expect(
            () => new streaming.StockDataStream({ credentials: { keyId: '', secret: '' } as any }),
        ).toThrow(/credentials/i);
    });
});

describe('base lifecycle & transport', () => {
    it('starts keepalive only after open and only pings an open socket', () => {
        vi.useFakeTimers();
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 10,
            pongWaitMs: 5,
            reconnect: false,
            wsFactory: () => sock,
        });

        stream.connect();
        expect(() => vi.advanceTimersByTime(30)).not.toThrow();
        expect(sock.pings).toBe(0);

        sock.emitEvent('open');
        vi.advanceTimersByTime(10);
        expect(sock.pings).toBe(1);
    });

    it('contains ping failures as CLIENT_ERROR and keeps the timer callback from throwing', () => {
        vi.useFakeTimers();
        const sock = new FakeSocket();
        const errors: string[] = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 10,
            pongWaitMs: 5,
            reconnect: false,
            wsFactory: () => sock,
        });
        stream.onError((message) => errors.push(message));
        stream.connect();
        sock.emitEvent('open');
        sock.throwOnPing = true;

        expect(() => vi.advanceTimersByTime(10)).not.toThrow();
        expect(errors).toContain('ping unavailable');
        expect(sock.terminated).toBe(false);
    });

    it('ignores every late event from a manually disconnected socket after reconnect', () => {
        vi.useFakeTimers();
        const sockets: FakeSocket[] = [];
        const errors: string[] = [];
        const trades: streaming.StreamTrade[] = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 10,
            pongWaitMs: 5,
            initialReconnectMs: 0,
            reconnectJitter: 0,
            wsFactory: trackingFactory(sockets),
        });
        stream.onError((message) => errors.push(message));
        stream.onTrade((trade) => trades.push(trade));

        stream.connect();
        const old = sockets[0];
        old.deferClose = true;
        old.emitEvent('open');
        stream.disconnect();
        stream.connect();
        const current = sockets[1];
        current.emitEvent('open');

        old.emitEvent('open');
        old.emitEvent('message', mpEncode([{ T: 'success', msg: 'authenticated' }]));
        old.emitEvent('message', mpEncode([{ T: 't', S: 'OLD', i: 1, p: 1, s: 1, t: new Date() }]));
        old.emitEvent('error', new Error('stale error'));
        old.emitEvent('pong');
        old.flushClose();
        vi.advanceTimersByTime(60_000);

        expect(stream.getState()).toBe(streaming.STATE.CONNECTED);
        expect(errors).not.toContain('stale error');
        expect(trades).toEqual([]);
        expect(sockets).toHaveLength(2);
        expect(current.closed).toBe(false);
    });

    it('does not let an open callback authenticate a replacement created by a state listener', () => {
        const sockets: FakeSocket[] = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: trackingFactory(sockets),
        });
        let replaced = false;
        stream.onStateChange((state) => {
            if (state === streaming.STATE.CONNECTED && !replaced) {
                replaced = true;
                stream.disconnect();
                stream.connect();
            }
        });

        stream.connect();
        sockets[0].emitEvent('open');

        expect(sockets).toHaveLength(2);
        expect(sockets[1].sent).toEqual([]);
        expect(stream.getState()).toBe(streaming.STATE.CONNECTING);
    });

    it('does not schedule reconnect after an onDisconnect listener already replaced the socket', () => {
        vi.useFakeTimers();
        const sockets: FakeSocket[] = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            initialReconnectMs: 10,
            reconnectJitter: 0,
            wsFactory: trackingFactory(sockets),
        });
        let replaced = false;
        stream.onDisconnect(() => {
            if (!replaced) {
                replaced = true;
                stream.connect();
            }
        });

        stream.connect();
        sockets[0].emitEvent('close');
        vi.advanceTimersByTime(100);

        expect(sockets).toHaveLength(2);
        expect(stream.getState()).toBe(streaming.STATE.CONNECTING);
    });

    it('does not close a replacement created by an auth-error listener', () => {
        const sockets: FakeSocket[] = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: trackingFactory(sockets),
        });
        stream.onError(() => {
            stream.disconnect();
            stream.connect();
        });

        stream.connect();
        sockets[0].emitEvent('open');
        sockets[0].emitEvent('message', mpEncode([{ T: 'error', code: 402, msg: 'bad key' }]));

        expect(sockets).toHaveLength(2);
        expect(sockets[1].closed).toBe(false);
        expect(stream.getState()).toBe(streaming.STATE.CONNECTING);
    });

    it('honors disconnect called from an onReconnecting listener', () => {
        vi.useFakeTimers();
        const sockets: FakeSocket[] = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            initialReconnectMs: 10,
            reconnectJitter: 0,
            wsFactory: trackingFactory(sockets),
        });
        stream.onReconnecting(() => stream.disconnect());
        stream.connect();
        sockets[0].emitEvent('close');

        vi.advanceTimersByTime(10);

        expect(sockets).toHaveLength(1);
        expect(stream.getState()).toBe(streaming.STATE.DISCONNECTED);
    });

    it.each([false, true])(
        'manual disconnect emits DISCONNECTED once when close is deferred=%s',
        (deferClose) => {
            const sock = new FakeSocket();
            sock.deferClose = deferClose;
            const stream = new streaming.StockDataStream({
                credentials: CREDS,
                pingIntervalMs: 0,
                wsFactory: () => sock,
            });
            let disconnects = 0;
            stream.onDisconnect(() => disconnects++);
            stream.connect();
            sock.emitEvent('open');

            stream.disconnect();
            sock.flushClose();

            expect(disconnects).toBe(1);
            expect(stream.getState()).toBe(streaming.STATE.DISCONNECTED);
        },
    );

    it('scopes pong and reconnect handling to the socket that created them', () => {
        vi.useFakeTimers();
        const sockets: FakeSocket[] = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 10,
            pongWaitMs: 5,
            initialReconnectMs: 0,
            maxReconnectMs: 0,
            reconnectJitter: 0,
            wsFactory: trackingFactory(sockets),
        });
        stream.connect();
        sockets[0].emitEvent('open');
        sockets[0].emitEvent('close');
        vi.advanceTimersByTime(0);

        const current = sockets[1];
        current.emitEvent('open');
        vi.advanceTimersByTime(10);
        sockets[0].emitEvent('pong');
        sockets[0].emitEvent('close');
        vi.advanceTimersByTime(5);

        expect(current.terminated).toBe(true);
        expect(sockets).toHaveLength(2);
    });

    it('replaces an outstanding pong timeout instead of leaving an older timeout active', () => {
        vi.useFakeTimers();
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 10,
            pongWaitMs: 15,
            reconnect: false,
            wsFactory: () => sock,
        });
        stream.connect();
        sock.emitEvent('open');

        vi.advanceTimersByTime(20);
        // Pause further pings so the second ping's timeout can be observed.
        sock.readyState = FakeSocket.CONNECTING;
        vi.advanceTimersByTime(5);
        expect(sock.terminated).toBe(false);
        vi.advanceTimersByTime(10);
        expect(sock.terminated).toBe(true);
    });

    it('walks through the lifecycle states', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            reconnect: false,
            wsFactory: () => sock,
        });
        expect(stream.getState()).toBe(streaming.STATE.DISCONNECTED);
        stream.connect();
        expect(stream.getState()).toBe(streaming.STATE.CONNECTING);
        sock.emitEvent('open');
        expect(stream.getState()).toBe(streaming.STATE.CONNECTED);
        sock.emitEvent('message', mpEncode([{ T: 'success', msg: 'authenticated' }]));
        expect(stream.getState()).toBe(streaming.STATE.AUTHENTICATED);
        stream.disconnect();
        expect(stream.getState()).toBe(streaming.STATE.DISCONNECTED);
    });

    it('fires onConnect / onDisconnect / onStateChange / AUTHORIZED listeners', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            reconnect: false,
            wsFactory: () => sock,
        });
        const states: string[] = [];
        let connected = false;
        let disconnected = false;
        let authorized = false;
        stream.onStateChange((s) => states.push(s));
        stream.onConnect(() => (connected = true));
        stream.onDisconnect(() => (disconnected = true));
        stream.on(streaming.EVENT.AUTHORIZED, () => (authorized = true));

        stream.connect();
        authenticateMd(sock);
        stream.disconnect();

        expect(connected).toBe(true);
        expect(authorized).toBe(true);
        expect(disconnected).toBe(true);
        expect(states).toContain(streaming.STATE.CONNECTING);
        expect(states).toContain(streaming.STATE.AUTHENTICATED);
        expect(states).toContain(streaming.STATE.DISCONNECTED);
    });

    it('disconnect() closes the socket and suppresses auto-reconnect', () => {
        vi.useFakeTimers();
        const sockets: FakeSocket[] = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: trackingFactory(sockets),
        });
        stream.connect();
        authenticateMd(sockets[0]);
        stream.disconnect();

        expect(sockets[0].closed).toBe(true);
        vi.advanceTimersByTime(60_000);
        expect(sockets).toHaveLength(1);
    });

    it('does not reconnect when reconnect is disabled', () => {
        vi.useFakeTimers();
        const sockets: FakeSocket[] = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            reconnect: false,
            wsFactory: trackingFactory(sockets),
        });
        stream.connect();
        authenticateMd(sockets[0]);
        sockets[0].emitEvent('close');
        vi.advanceTimersByTime(60_000);
        expect(sockets).toHaveLength(1);
    });

    it('grows the reconnect backoff delay exponentially between attempts', () => {
        vi.useFakeTimers();
        const sockets: FakeSocket[] = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            backoff: true,
            reconnectJitter: 0,
            wsFactory: trackingFactory(sockets),
        });
        stream.connect();

        // First drop: scheduled with the initial 1s delay.
        sockets[0].emitEvent('close');
        vi.advanceTimersByTime(999);
        expect(sockets).toHaveLength(1);
        vi.advanceTimersByTime(1);
        expect(sockets).toHaveLength(2);

        // Second drop: delay doubled to 2s.
        sockets[1].emitEvent('close');
        vi.advanceTimersByTime(1999);
        expect(sockets).toHaveLength(2);
        vi.advanceTimersByTime(1);
        expect(sockets).toHaveLength(3);
    });

    it('stops reconnecting after maxReconnectAttempts is reached', () => {
        vi.useFakeTimers();
        const sockets: FakeSocket[] = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            backoff: false,
            reconnectJitter: 0,
            maxReconnectAttempts: 2,
            wsFactory: trackingFactory(sockets),
        });
        stream.connect();

        // Two reconnects are allowed, then it gives up.
        for (let i = 0; i < 5; i++) {
            sockets[sockets.length - 1].emitEvent('close');
            vi.advanceTimersByTime(1000);
        }
        // initial socket + 2 reconnect attempts = 3 total.
        expect(sockets).toHaveLength(3);
    });

    it('treats a market-data auth failure as terminal (no reconnect)', () => {
        vi.useFakeTimers();
        const sockets: FakeSocket[] = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            reconnectJitter: 0,
            wsFactory: trackingFactory(sockets),
        });
        const errors: string[] = [];
        stream.onError((e) => errors.push(e));
        stream.connect();
        sockets[0].emitEvent('open');
        // 402 = auth failed -> terminal.
        sockets[0].emitEvent('message', mpEncode([{ T: 'error', code: 402, msg: 'auth failed' }]));

        expect(errors).toContain('auth failed');
        vi.advanceTimersByTime(60_000);
        expect(sockets).toHaveLength(1); // never reconnected
    });

    it('is idempotent: a second connect() while connected is a no-op', () => {
        const sockets: FakeSocket[] = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: trackingFactory(sockets),
        });
        stream.connect();
        stream.connect();
        expect(sockets).toHaveLength(1);
    });

    it('emits an error when a frame cannot be decoded', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        const errors: string[] = [];
        stream.onError((e) => errors.push(e));
        stream.connect();
        sock.emitEvent('open');
        // 0xc1 is a reserved/never-used msgpack byte -> decode throws.
        sock.emitEvent('message', new Uint8Array([0xc1]));
        expect(errors.some((e) => /failed to decode message/.test(e))).toBe(true);
    });

    it('contains decoded null and mapper failures, then continues processing messages', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        const errors: string[] = [];
        const trades: streaming.StreamTrade[] = [];
        stream.onError((message) => errors.push(message));
        stream.onTrade((trade) => trades.push(trade));
        stream.connect();
        authenticateMd(sock);

        expect(() => sock.emitEvent('message', mpEncode(null))).not.toThrow();
        expect(() => sock.emitEvent('message', mpEncode([null]))).not.toThrow();
        expect(() =>
            sock.emitEvent('message', mpEncode([{ T: 'o', S: 'BTC/USD', b: [null], a: [] }])),
        ).not.toThrow();
        sock.emitEvent(
            'message',
            mpEncode([{ T: 't', S: 'AAPL', i: 1, x: 'V', p: 10, s: 1, t: new Date() }]),
        );

        expect(errors.length).toBeGreaterThanOrEqual(2);
        expect(trades).toHaveLength(1);
        expect(trades[0].symbol).toBe('AAPL');
    });

    it('exposes EventEmitter-compatible listener management with chainable returns', () => {
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => new FakeSocket(),
        });
        const first = vi.fn();
        const second = vi.fn();

        expect(stream.on('custom', first)).toBe(stream);
        expect(stream.once('custom', second)).toBe(stream);
        expect(stream.listenerCount('custom')).toBe(2);
        expect(stream.eventNames()).toContain('custom');
        expect(stream.off('custom', first)).toBe(stream);
        expect(stream.removeListener('custom', second)).toBe(stream);
        expect(stream.on('custom', first).removeAllListeners('custom')).toBe(stream);
        expect(stream.listenerCount('custom')).toBe(0);
    });

    it('surfaces socket-level error events via onError', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        const errors: string[] = [];
        stream.onError((e) => errors.push(e));
        stream.connect();
        sock.emitEvent('error', new Error('boom'));
        expect(errors).toContain('boom');
    });

    it('does not ping when pingIntervalMs is 0', () => {
        vi.useFakeTimers();
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            reconnect: false,
            wsFactory: () => sock,
        });
        stream.connect();
        sock.emitEvent('open');
        vi.advanceTimersByTime(60_000);
        expect(sock.pings).toBe(0);
    });
});

describe('MarketDataStream subscription management', () => {
    it('sends an unsubscribe frame for a channel when authenticated', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        stream.connect();
        authenticateMd(sock);
        stream.subscribeForTrades(['AAPL', 'MSFT']);
        stream.unsubscribeFromTrades(['AAPL']);

        const unsub = findFrame(sentMsgpack(sock), 'unsubscribe');
        expect(unsub).toEqual({ action: 'unsubscribe', trades: ['AAPL'] });
        expect(stream.getSubscriptions().trades).toEqual(['MSFT']);
    });

    it('subscribes and unsubscribes on the imbalances channel', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        stream.connect();
        authenticateMd(sock);
        stream.subscribeForImbalances(['INAQU', 'AAPL']);
        stream.unsubscribeFromImbalances(['AAPL']);

        const sub = sentMsgpack(sock).filter((f) => f.action === 'subscribe').at(-1);
        expect(sub).toEqual({ action: 'subscribe', imbalances: ['INAQU', 'AAPL'] });
        const unsub = findFrame(sentMsgpack(sock), 'unsubscribe');
        expect(unsub).toEqual({ action: 'unsubscribe', imbalances: ['AAPL'] });
        expect(stream.getSubscriptions().imbalances).toEqual(['INAQU']);
    });

    it('only mutates local state (no frames) while not authenticated', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        stream.subscribeForQuotes(['AAPL']);
        stream.unsubscribeFromQuotes(['AAPL']);
        expect(sock.sent).toHaveLength(0);
        expect(stream.getSubscriptions().quotes).toEqual([]);
    });

    it('getSubscriptions returns an independent copy', () => {
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => new FakeSocket(),
        });
        stream.subscribeForBars(['AAPL']);
        const snapshot = stream.getSubscriptions();
        snapshot.bars.push('ZZZ');
        expect(stream.getSubscriptions().bars).toEqual(['AAPL']);
    });

    it('syncs state and emits SUBSCRIPTION on a subscription control frame', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        let snapshot: Record<string, string[]> | undefined;
        stream.on(streaming.EVENT.SUBSCRIPTION, (s) => (snapshot = s));
        stream.connect();
        authenticateMd(sock);
        sock.emitEvent(
            'message',
            mpEncode([{ T: 'subscription', trades: ['AAPL'], quotes: ['MSFT'] }]),
        );

        expect(snapshot?.trades).toEqual(['AAPL']);
        expect(stream.getSubscriptions().quotes).toEqual(['MSFT']);
    });

    it('dedupes symbols and only sends newly-added ones incrementally', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        stream.connect();
        authenticateMd(sock);
        stream.subscribeForTrades(['AAPL']);
        stream.subscribeForTrades(['AAPL', 'MSFT']);

        expect(stream.getSubscriptions().trades).toEqual(['AAPL', 'MSFT']);
        const subs = sentMsgpack(sock).filter((f) => f.action === 'subscribe');
        expect(subs.at(-1)).toEqual({ action: 'subscribe', trades: ['MSFT'] });
    });

    it('defaults the stock feed to iex and derives the option URL', () => {
        const urls: string[] = [];
        const factory = (url: string) => {
            urls.push(url);
            return new FakeSocket();
        };
        new streaming.StockDataStream({ credentials: CREDS, pingIntervalMs: 0, wsFactory: factory }).connect();
        new streaming.OptionDataStream({ credentials: CREDS, pingIntervalMs: 0, wsFactory: factory }).connect();
        expect(urls[0]).toBe('wss://stream.data.alpaca.markets/v2/iex');
        expect(urls[1]).toBe('wss://stream.data.alpaca.markets/v1beta1/indicative');
    });
});

describe('stream mappers', () => {
    const ts = new Date('2026-01-02T15:04:05Z');

    it('mapQuote maps bid/ask fields', () => {
        const q = streaming.mapQuote({
            T: 'q', S: 'AAPL', bx: 'V', bp: 1.1, bs: 2, ax: 'W', ap: 1.2, as: 3, t: ts, c: ['R'], z: 'C',
        });
        expect(q).toMatchObject({
            symbol: 'AAPL', bidExchange: 'V', bidPrice: 1.1, bidSize: 2,
            askExchange: 'W', askPrice: 1.2, askSize: 3, conditions: ['R'], tape: 'C',
        });
        expect(q.timestamp).toBeInstanceOf(Date);
    });

    it('mapQuote defaults conditions to an empty array', () => {
        const q = streaming.mapQuote({ T: 'q', S: 'AAPL', bp: 1, bs: 1, ap: 2, as: 1, t: ts } as any);
        expect(q.conditions).toEqual([]);
    });

    it('mapStatus maps status/reason codes', () => {
        const s = streaming.mapStatus({
            T: 's', S: 'AAPL', sc: 'H', sm: 'Halted', rc: 'T12', rm: 'News', t: ts, z: 'C',
        });
        expect(s).toMatchObject({
            symbol: 'AAPL', statusCode: 'H', statusMessage: 'Halted',
            reasonCode: 'T12', reasonMessage: 'News', tape: 'C',
        });
    });

    it('mapLuld maps limit up/down prices', () => {
        const l = streaming.mapLuld({ T: 'l', S: 'AAPL', u: 10.5, d: 9.5, i: 'B', t: ts, z: 'C' });
        expect(l).toMatchObject({ symbol: 'AAPL', limitUpPrice: 10.5, limitDownPrice: 9.5, indicator: 'B', tape: 'C' });
    });

    it('mapImbalance maps symbol/price/tape', () => {
        const i = streaming.mapImbalance({ T: 'i', S: 'INAQU', p: 9.12, z: 'C', t: ts });
        expect(i).toMatchObject({ symbol: 'INAQU', price: 9.12, tape: 'C' });
        expect(i.timestamp).toBeInstanceOf(Date);
    });

    it('mapCorrection maps original/corrected fields', () => {
        const c = streaming.mapCorrection({
            T: 'c', S: 'AAPL', x: 'V', oi: 1, op: 10, os: 5, oc: ['@'], ci: 2, cp: 11, cs: 6, cc: ['@', 'I'], t: ts, z: 'C',
        });
        expect(c).toMatchObject({
            symbol: 'AAPL', exchange: 'V', originalId: 1, originalPrice: 10, originalSize: 5,
            originalConditions: ['@'], correctedId: 2, correctedPrice: 11, correctedSize: 6, correctedConditions: ['@', 'I'],
        });
    });

    it('mapCancelError maps cancel fields', () => {
        const x = streaming.mapCancelError({ T: 'x', S: 'AAPL', i: 7, x: 'V', p: 10, s: 100, a: 'X', z: 'C', t: ts });
        expect(x).toMatchObject({ symbol: 'AAPL', id: 7, exchange: 'V', price: 10, size: 100, action: 'X', tape: 'C' });
    });

    it('mapOrderbook maps bid/ask levels and reset flag', () => {
        const o = streaming.mapOrderbook({
            T: 'o', S: 'BTC/USD', t: ts, b: [{ p: 100, s: 1 }], a: [{ p: 101, s: 2 }], r: true,
        });
        expect(o.symbol).toBe('BTC/USD');
        expect(o.bids).toEqual([{ price: 100, size: 1 }]);
        expect(o.asks).toEqual([{ price: 101, size: 2 }]);
        expect(o.reset).toBe(true);
    });

    it('mapOrderbook defaults missing levels and reset', () => {
        const o = streaming.mapOrderbook({ T: 'o', S: 'BTC/USD', t: ts } as any);
        expect(o.bids).toEqual([]);
        expect(o.asks).toEqual([]);
        expect(o.reset).toBe(false);
    });

    it('mapNews maps news fields and parses dates', () => {
        const n = streaming.mapNews({
            T: 'n', id: 9, headline: 'H', summary: 'S', author: 'A',
            created_at: '2026-01-02T00:00:00Z', updated_at: '2026-01-02T00:00:01Z',
            url: 'http://x', content: 'C', symbols: ['AAPL'], source: 'src',
        });
        expect(n).toMatchObject({ id: 9, headline: 'H', summary: 'S', author: 'A', url: 'http://x', content: 'C', symbols: ['AAPL'], source: 'src' });
        expect(n.createdAt).toBeInstanceOf(Date);
        expect(n.updatedAt).toBeInstanceOf(Date);
    });

    it('mapTradeUpdate parses timestamp, renames fields, and preserves extras', () => {
        const u = streaming.mapTradeUpdate({
            event: 'fill',
            timestamp: '2026-01-02T00:00:00Z',
            execution_id: 'exec-1',
            position_qty: '5',
            price: '187.25',
            qty: '10',
            order: { symbol: 'AAPL', client_order_id: 'cid-1', filled_qty: '10' },
            extra: 'keep-me',
        });
        expect(u.event).toBe('fill');
        expect(u.timestamp).toBeInstanceOf(Date);
        expect(u.executionId).toBe('exec-1');
        expect(u.positionQty).toBe('5');
        expect(u.order.symbol).toBe('AAPL');
        // order is a deserialized Order: snake_case wire keys are mapped to camelCase...
        expect(u.order.clientOrderId).toBe('cid-1');
        expect(u.order.filledQty).toBe('10');
        // ...and the raw snake_case keys are still preserved via passthrough.
        expect(u.order.client_order_id).toBe('cid-1');
        expect((u as any).extra).toBe('keep-me');
    });

    it('mapTradeUpdate tolerates an empty payload', () => {
        const u = streaming.mapTradeUpdate({});
        expect(u.event).toBe('');
        expect(u.order).toEqual({});
        expect(u.timestamp).toBeUndefined();
    });
});

describe('MarketDataStream dispatch wiring', () => {
    it('routes every frame type to its typed event', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        const seen: Record<string, unknown> = {};
        stream.onQuote((q) => (seen.quote = q));
        stream.onUpdatedBar((b) => (seen.updatedBar = b));
        stream.onDailyBar((b) => (seen.dailyBar = b));
        stream.onStatus((s) => (seen.status = s));
        stream.onLuld((l) => (seen.luld = l));
        stream.onImbalance((i) => (seen.imbalance = i));
        stream.onCorrection((c) => (seen.correction = c));
        stream.onCancelError((x) => (seen.cancelError = x));
        stream.onOrderbook((o) => (seen.orderbook = o));
        stream.onNews((n) => (seen.news = n));
        stream.connect();
        authenticateMd(sock);

        const ts = new Date('2026-01-02T15:04:05Z');
        sock.emitEvent(
            'message',
            mpEncode([
                { T: 'q', S: 'AAPL', bp: 1, bs: 1, ap: 2, as: 1, t: ts },
                { T: 'u', S: 'AAPL', o: 1, h: 2, l: 0.5, c: 1.5, v: 100, t: ts },
                { T: 'd', S: 'AAPL', o: 1, h: 2, l: 0.5, c: 1.5, v: 100, t: ts },
                { T: 's', S: 'AAPL', sc: 'H', t: ts },
                { T: 'l', S: 'AAPL', u: 10, d: 9, t: ts },
                { T: 'i', S: 'AAPL', p: 9.12, z: 'C', t: ts },
                { T: 'c', S: 'AAPL', oi: 1, op: 10, os: 1, ci: 2, cp: 11, cs: 1, t: ts },
                { T: 'x', S: 'AAPL', i: 1, x: 'V', p: 10, s: 1, t: ts },
                { T: 'o', S: 'BTC/USD', t: ts, b: [{ p: 100, s: 1 }], a: [{ p: 101, s: 2 }] },
                { T: 'n', id: 1, headline: 'H', symbols: ['AAPL'] },
            ]),
        );

        expect((seen.quote as streaming.StreamQuote).symbol).toBe('AAPL');
        expect((seen.updatedBar as streaming.StreamBar).close).toBe(1.5);
        expect((seen.dailyBar as streaming.StreamBar).open).toBe(1);
        expect((seen.status as streaming.StreamStatus).statusCode).toBe('H');
        expect((seen.luld as streaming.StreamLuld).limitUpPrice).toBe(10);
        expect((seen.imbalance as streaming.StreamImbalance).price).toBe(9.12);
        expect((seen.correction as streaming.StreamCorrection).correctedPrice).toBe(11);
        expect((seen.cancelError as streaming.StreamCancelError).id).toBe(1);
        expect((seen.orderbook as streaming.StreamOrderbook).bids).toEqual([{ price: 100, size: 1 }]);
        expect((seen.news as streaming.StreamNews).headline).toBe('H');
    });
});

describe('TradingStream lifecycle', () => {
    it('surfaces action:error frames with the Alpaca error message and remains usable', () => {
        const sock = new FakeSocket();
        const errors: string[] = [];
        const updates: streaming.TradeUpdate[] = [];
        const stream = new streaming.TradingStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        stream.onError((message) => errors.push(message));
        stream.onTradeUpdate((update) => updates.push(update));
        stream.connect();
        authorizeTrading(sock);

        sock.emitEvent(
            'message',
            JSON.stringify({ action: 'error', data: { error_message: 'invalid listen request' } }),
        );
        sock.emitEvent(
            'message',
            JSON.stringify({ stream: 'trade_updates', data: { event: 'fill', order: { symbol: 'AAPL' } } }),
        );

        expect(errors).toContain('invalid listen request');
        expect(updates).toHaveLength(1);
    });

    it('contains malformed trading frames and continues processing later updates', () => {
        const sock = new FakeSocket();
        const errors: string[] = [];
        const updates: streaming.TradeUpdate[] = [];
        const stream = new streaming.TradingStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        stream.onError((message) => errors.push(message));
        stream.onTradeUpdate((update) => updates.push(update));
        stream.connect();
        authorizeTrading(sock);

        expect(() => sock.emitEvent('message', 'null')).not.toThrow();
        expect(() => sock.emitEvent('message', '[]')).not.toThrow();
        expect(() =>
            sock.emitEvent(
                'message',
                JSON.stringify({ stream: 'trade_updates', data: { event: 'fill', order: null } }),
            ),
        ).not.toThrow();
        sock.emitEvent(
            'message',
            JSON.stringify({ stream: 'trade_updates', data: { event: 'fill', order: { symbol: 'AAPL' } } }),
        );

        expect(errors.length).toBeGreaterThanOrEqual(2);
        expect(updates).toHaveLength(1);
    });

    it('emits SUBSCRIPTION on a listening frame', () => {
        const sock = new FakeSocket();
        const stream = new streaming.TradingStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        let streams: unknown;
        stream.on(streaming.EVENT.SUBSCRIPTION, (s) => (streams = s));
        stream.subscribeTradeUpdates();
        stream.connect();
        authorizeTrading(sock);
        sock.emitEvent('message', JSON.stringify({ stream: 'listening', data: { streams: ['trade_updates'] } }));
        expect(streams).toEqual(['trade_updates']);
    });

    it('re-sends the listen frame after a reconnect', () => {
        vi.useFakeTimers();
        const sockets: FakeSocket[] = [];
        const stream = new streaming.TradingStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            backoff: false,
            reconnectJitter: 0,
            wsFactory: trackingFactory(sockets),
        });
        stream.subscribeTradeUpdates();
        stream.connect();
        authorizeTrading(sockets[0]);
        expect(findFrame(sentJson(sockets[0]), 'listen')).toBeDefined();

        sockets[0].emitEvent('close');
        vi.advanceTimersByTime(1000);
        expect(sockets).toHaveLength(2);

        authorizeTrading(sockets[1]);
        expect(findFrame(sentJson(sockets[1]), 'listen')).toEqual({
            action: 'listen',
            data: { streams: ['trade_updates'] },
        });
    });

    it('defaults to the paper endpoint', () => {
        let seenUrl = '';
        new streaming.TradingStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: (url) => {
                seenUrl = url;
                return new FakeSocket();
            },
        }).connect();
        expect(seenUrl).toBe('wss://paper-api.alpaca.markets/stream');
    });
});

describe('awaitable authentication outcome', () => {
    it('resolves whenAuthenticated() with a success result', async () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        stream.connect();
        const pending = stream.whenAuthenticated();
        authenticateMd(sock);

        const result = await pending;
        expect(result.status).toBe(streaming.STREAM_AUTH_STATUS.AUTHENTICATED);
        expect(result.authenticated).toBe(true);
        await expect(stream.waitForAuthentication()).resolves.toBe(true);
    });

    it('resolves with a server-rejected result (including the code) on auth failure', async () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            reconnect: false,
            wsFactory: () => sock,
        });
        stream.onError(() => {});
        stream.connect();
        sock.emitEvent('open');
        sock.emitEvent('message', mpEncode([{ T: 'error', code: 402, msg: 'auth failed' }]));

        const result = await stream.whenAuthenticated();
        expect(result.status).toBe(streaming.STREAM_AUTH_STATUS.SERVER_REJECTED);
        expect(result.authenticated).toBe(false);
        expect(result.code).toBe(402);
        expect(result.message).toBe('auth failed');
    });

    it('resolves with a closed result when disconnected before auth', async () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            reconnect: false,
            wsFactory: () => sock,
        });
        stream.connect();
        sock.emitEvent('open');
        stream.disconnect();

        const result = await stream.whenAuthenticated();
        expect(result.status).toBe(streaming.STREAM_AUTH_STATUS.CLOSED);
        expect(result.authenticated).toBe(false);
    });

    it('waitForAuthentication(timeoutMs) resolves false on timeout without settling the real outcome', async () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        stream.connect();
        sock.emitEvent('open'); // never authenticates

        const timedOut = await stream.waitForAuthenticationResult(20);
        expect(timedOut.status).toBe(streaming.STREAM_AUTH_STATUS.TIMEOUT);
        expect(timedOut.authenticated).toBe(false);

        // The underlying outcome is still pending: a later auth resolves it.
        authenticateMd(sock);
        const real = await stream.whenAuthenticated();
        expect(real.status).toBe(streaming.STREAM_AUTH_STATUS.AUTHENTICATED);
    });
});

describe('reconnect lifecycle events', () => {
    it('emits reconnecting(attempt) then reconnected after re-auth', () => {
        vi.useFakeTimers();
        const sockets: FakeSocket[] = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            backoff: false,
            reconnectJitter: 0,
            wsFactory: trackingFactory(sockets),
        });
        const attempts: number[] = [];
        let reconnected = 0;
        stream.onReconnecting((a) => attempts.push(a));
        stream.onReconnected(() => reconnected++);

        stream.connect();
        authenticateMd(sockets[0]);

        // Drop and let the reconnect timer fire.
        sockets[0].emitEvent('close');
        expect(attempts).toEqual([]); // not emitted until the timer fires
        vi.advanceTimersByTime(1000);
        expect(attempts).toEqual([1]);
        expect(sockets).toHaveLength(2);

        // Reconnected only after the new connection re-authenticates.
        expect(reconnected).toBe(0);
        authenticateMd(sockets[1]);
        expect(reconnected).toBe(1);
    });

    it('does not emit reconnected on the first (non-reconnect) auth', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        let reconnected = 0;
        stream.onReconnected(() => reconnected++);
        stream.connect();
        authenticateMd(sock);
        expect(reconnected).toBe(0);
    });
});

describe('listener exception isolation & executor offload', () => {
    it('a throwing listener does not break dispatch to other listeners or the protocol', () => {
        const sock = new FakeSocket();
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => sock,
        });
        const seen: string[] = [];
        stream.onTrade(() => {
            throw new Error('listener boom');
        });
        stream.onTrade((t) => seen.push(t.symbol));
        stream.connect();
        authenticateMd(sock);

        const ts = new Date('2026-01-02T15:04:05Z');
        expect(() =>
            sock.emitEvent('message', mpEncode([{ T: 't', S: 'AAPL', i: 1, p: 1, s: 1, t: ts }])),
        ).not.toThrow();
        // The non-throwing listener still ran.
        expect(seen).toEqual(['AAPL']);
        // The stream is still healthy and processing frames.
        expect(stream.getState()).toBe(streaming.STATE.AUTHENTICATED);
    });

    it('routes callbacks through a supplied callbackExecutor', () => {
        const sock = new FakeSocket();
        const tasks: Array<() => void> = [];
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            // Queue callbacks instead of running them synchronously.
            callbackExecutor: (task) => tasks.push(task),
            wsFactory: () => sock,
        });
        const seen: string[] = [];
        stream.onTrade((t) => seen.push(t.symbol));
        stream.connect();
        authenticateMd(sock);

        const ts = new Date('2026-01-02T15:04:05Z');
        sock.emitEvent('message', mpEncode([{ T: 't', S: 'AAPL', i: 1, p: 1, s: 1, t: ts }]));
        // Nothing ran yet - the executor queued the work.
        expect(seen).toEqual([]);
        tasks.forEach((t) => t());
        expect(seen).toEqual(['AAPL']);
    });
});

describe('subscription symbol validation', () => {
    it('rejects blank or non-string symbols', () => {
        const stream = new streaming.StockDataStream({
            credentials: CREDS,
            pingIntervalMs: 0,
            wsFactory: () => new FakeSocket(),
        });
        expect(() => stream.subscribeForTrades([''])).toThrow(/non-empty/i);
        expect(() => stream.subscribeForTrades(['  '])).toThrow(/non-empty/i);
        expect(() => stream.subscribeForQuotes([undefined as any])).toThrow(/non-empty/i);
        // A valid symbol is accepted.
        expect(() => stream.subscribeForTrades(['AAPL'])).not.toThrow();
    });
});
